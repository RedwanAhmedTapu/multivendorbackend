// tests/payout-platform.test.ts
//
// Vendor payout platform on the ledger (DB-free):
//   pure rules — every cycle (incl. DAILY), Dhaka calendar days, period keys,
//   account masking, eligibility (hold window, open items, threshold, holds,
//   missing verified account), policy validation and vendor overrides;
//   service — preview/draft (verified-account vendors only, snapshots),
//   submit/approve (maker-checker, snapshot refresh, balance drop → held),
//   mark paid (trxId + proof, or an explicit ≥15-char waiver; counters once),
//   export (approved only, hash recorded, masked unless allowed),
//   fail → bank-confirmed reversal (dedicated voucher, balance restored),
//   hold/resume into a DIFFERENT batch, cycle settings + idempotent
//   auto-propose into PENDING_APPROVAL, accounts lifecycle, vendor summary /
//   statement isolation, routes (flag gate, admin-only, no vendor id from the
//   request, legacy flow stays disabled).
//   npx tsx --test tests/payout-platform.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import {
  DEFAULT_PAYOUT_POLICY,
  batchNumberFor,
  computeEligibility,
  effectiveRule,
  isPayoutDay,
  maskAccountNumber,
  nextPayoutDate,
  periodKeyFor,
  validatePayoutPolicy,
  type PayoutPolicy,
} from "../src/modules/payouts/payout.rules.ts";
import { buildBatchWorkbook } from "../src/modules/payouts/payout.export.ts";
import { createPayoutService, PayoutError } from "../src/modules/payouts/payout.service.ts";
import { createFakeBillingDb } from "./support/fake-billing-db.ts";

const NOW = new Date("2026-11-06T06:00:00Z"); // Friday, 12:00 in Dhaka
const day = (s: string) => new Date(`${s}T00:00:00+06:00`);
const iso = (d: Date) => d.toISOString();
const ADMIN = { userId: "U_ADMIN", name: "Admin" };
const ADMIN2 = { userId: "U_ADMIN2", name: "Second Admin" };
const P = (o: Partial<PayoutPolicy> = {}): PayoutPolicy => ({ ...DEFAULT_PAYOUT_POLICY, ...o });

// ─── pure rules ─────────────────────────────────────────────────────────────

test("next payout date: DAILY, weekly, bi-weekly, monthly (31 → month end), quarterly, custom — all in Dhaka calendar days; stable period keys; masked numbers", () => {
  assert.equal(iso(nextPayoutDate(P({ cycle: "DAILY" }), NOW)), iso(day("2026-11-06")));
  // 23:30 UTC Thursday is already Friday in Dhaka.
  assert.equal(iso(nextPayoutDate(P({ cycle: "DAILY" }), new Date("2026-11-05T19:30:00Z"))), iso(day("2026-11-06")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "WEEKLY", weekday: 5 }), NOW)), iso(day("2026-11-06")), "today is Friday");
  assert.equal(iso(nextPayoutDate(P({ cycle: "WEEKLY", weekday: 0 }), NOW)), iso(day("2026-11-08")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "WEEKLY", weekday: 4 }), NOW)), iso(day("2026-11-12")));
  const bi = P({ cycle: "BIWEEKLY", anchorDate: "2026-10-30" });
  assert.equal(iso(nextPayoutDate(bi, NOW)), iso(day("2026-11-13")));
  assert.equal(iso(nextPayoutDate(bi, day("2026-11-13"))), iso(day("2026-11-13")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "MONTHLY", monthDays: [1, 15] }), NOW)), iso(day("2026-11-15")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "MONTHLY", monthDays: [31] }), day("2027-02-02"))), iso(day("2027-02-28")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "QUARTERLY", monthDays: [5] }), NOW)), iso(day("2027-01-05")));
  assert.equal(iso(nextPayoutDate(P({ cycle: "CUSTOM", customIntervalDays: 10, anchorDate: "2026-11-01" }), NOW)), iso(day("2026-11-11")));
  assert.equal(isPayoutDay(P({ cycle: "WEEKLY", weekday: 5 }), NOW), true);
  assert.equal(isPayoutDay(P({ cycle: "WEEKLY", weekday: 6 }), NOW), false);
  assert.equal(isPayoutDay(P({ cycle: "DAILY" }), NOW), true);

  assert.equal(periodKeyFor("DAILY", NOW), "D-2026-11-06");
  assert.equal(periodKeyFor("WEEKLY", NOW), "W-2026-45");
  assert.equal(periodKeyFor("BIWEEKLY", NOW), "B-2026-11-06");
  assert.equal(periodKeyFor("MONTHLY", NOW), "M-2026-11");
  assert.equal(periodKeyFor("QUARTERLY", NOW), "Q-2026-Q4");
  assert.equal(periodKeyFor("CUSTOM", NOW), "C-2026-11-06");

  assert.equal(maskAccountNumber("0123456789012"), "****9012");
  assert.equal(maskAccountNumber(""), "****");
  assert.equal(batchNumberFor(NOW, 7), "PO-20261106-007");
});

test("eligibility: hold-window credits and open items are not payable; threshold, pause, hold, platform hold and a missing verified account block; never negative", () => {
  const rule = effectiveRule(P({ minThreshold: "500" }), null);
  const e = computeEligibility({ balance: "5000", recentNet: "1200", openItems: "800", rule, now: NOW });
  assert.deepEqual([e.available, e.payable, e.amount, e.reasons], ["3000.00", true, "3000.00", []]);
  assert.deepEqual(computeEligibility({ balance: "5000", recentNet: "-900", openItems: "0", rule, now: NOW }).available, "5000.00", "net debits (refunds) in the window don't add money");
  assert.deepEqual(computeEligibility({ balance: "100", recentNet: "500", openItems: "0", rule, now: NOW }).reasons, ["NOTHING_DUE"]);
  assert.deepEqual(computeEligibility({ balance: "-300", recentNet: "0", openItems: "0", rule, now: NOW }).available, "0.00");
  assert.deepEqual(computeEligibility({ balance: "499.99", recentNet: "0", openItems: "0", rule, now: NOW }).reasons, ["BELOW_THRESHOLD"]);
  assert.equal(computeEligibility({ balance: "500", recentNet: "0", openItems: "0", rule, now: NOW }).payable, true, "exactly the threshold is payable");
  const noAccount = computeEligibility({ balance: "5000", recentNet: "0", openItems: "0", rule, now: NOW, hasVerifiedAccount: false });
  assert.deepEqual([noAccount.payable, noAccount.amount, noAccount.reasons], [false, "0.00", ["NO_VERIFIED_ACCOUNT"]]);
  const held = effectiveRule(P(), { cycle: null, weekday: null, monthDays: [], customIntervalDays: null, anchorDate: null, minThreshold: null, settlementDelayDays: null, requireApproval: null, paused: true, holdUntil: new Date("2026-12-01"), holdReason: "KYC" });
  assert.deepEqual(computeEligibility({ balance: "5000", recentNet: "0", openItems: "0", rule: held, now: NOW }).reasons, ["PAUSED", "ON_HOLD"]);
  assert.deepEqual(computeEligibility({ balance: "5000", recentNet: "0", openItems: "0", rule: effectiveRule(P({ holdAll: true }), null), now: NOW }).reasons, ["PLATFORM_HOLD"]);
});

test("policy validation (DAILY is a valid cycle) and vendor overrides", () => {
  assert.equal(validatePayoutPolicy(DEFAULT_PAYOUT_POLICY).ok, true);
  assert.equal(validatePayoutPolicy({ ...DEFAULT_PAYOUT_POLICY, cycle: "DAILY" }).ok, true);
  for (const bad of [{ cycle: "HOURLY" }, { weekday: 7 }, { monthDays: [] }, { monthDays: [0] }, { cycle: "CUSTOM", customIntervalDays: null }, { cycle: "CUSTOM", customIntervalDays: 7, anchorDate: null }, { minThreshold: "-1" }, { settlementDelayDays: 400 }, { autoPropose: "yes" }])
    assert.equal(validatePayoutPolicy({ ...DEFAULT_PAYOUT_POLICY, ...bad }).ok, false, JSON.stringify(bad));
  const r = effectiveRule(P({ cycle: "WEEKLY", minThreshold: "500" }), { cycle: "MONTHLY", weekday: null, monthDays: [10], customIntervalDays: null, anchorDate: null, minThreshold: "2000", settlementDelayDays: 14, requireApproval: null, paused: false, holdUntil: null, holdReason: null });
  assert.deepEqual([r.cycle, r.monthDays, r.minThreshold, r.settlementDelayDays, r.overridden.sort()], ["MONTHLY", [10], "2000.00", 14, ["cycle", "minThreshold", "monthDays", "settlementDelayDays"]]);
});

// ─── service ────────────────────────────────────────────────────────────────

function world(opts: { policy?: Partial<PayoutPolicy> } = {}) {
  const policy = { ...DEFAULT_PAYOUT_POLICY, cycle: "WEEKLY", weekday: 5, minThreshold: "500", settlementDelayDays: 7, refundWindowDays: 7, ...opts.policy };
  const db = createFakeBillingDb({
    vendor: [
      { id: "V1", storeName: "Alpha" },
      { id: "V2", storeName: "Beta" },
      { id: "V3", storeName: "Gamma" },
      { id: "V4", storeName: "Delta" },
    ],
    user: [{ id: "U_SYS", isSystemActor: true }],
    platformSettings: [{ key: "payout.policy", value: JSON.stringify(policy) }],
    vendorPayable: [
      { id: "VP1", vendorId: "V1", balance: "6000", totalPaid: "0", totalPayouts: 0, totalReversedAmount: "0", totalReversals: 0 },
      { id: "VP2", vendorId: "V2", balance: "300", totalPaid: "0", totalPayouts: 0, totalReversedAmount: "0", totalReversals: 0 },
      { id: "VP3", vendorId: "V3", balance: "2500", totalPaid: "0", totalPayouts: 0, totalReversedAmount: "0", totalReversals: 0 },
      { id: "VP4", vendorId: "V4", balance: "3000", totalPaid: "0", totalPayouts: 0, totalReversedAmount: "0", totalReversals: 0 }, // no verified account
    ],
    vendorPaymentAccount: [
      { id: "ACC1", vendorId: "V1", type: "BANK", bankBranchId: "BR1", accountName: "Alpha Traders", accountNumber: "123456789012", payoutStatus: "VERIFIED", isActive: true, isPayoutDefault: true, verifiedAt: new Date("2026-01-01T00:00:00Z") },
      { id: "ACC2", vendorId: "V2", type: "BANK", bankBranchId: "BR3", accountName: "Beta Store", accountNumber: "555666777888", payoutStatus: "VERIFIED", isActive: true, isPayoutDefault: true, verifiedAt: new Date("2026-01-01T00:00:00Z") },
      { id: "ACC3", vendorId: "V3", type: "BANK", bankBranchId: "BR2", accountName: "Gamma Store", accountNumber: "999888777666", payoutStatus: "VERIFIED", isActive: true, isPayoutDefault: true, verifiedAt: new Date("2026-01-01T00:00:00Z") },
    ],
    chartOfAccount: [
      { id: "COA1", entityType: "VENDOR", entityId: "V1", name: "Receivable from Platform" },
      { id: "COA3", entityType: "VENDOR", entityId: "V3", name: "Receivable from Platform" },
      { id: "COA4", entityType: "VENDOR", entityId: "V4", name: "Receivable from Platform" },
    ],
    ledgerEntry: [
      { id: "L1", accountId: "COA1", debitAmount: "1000", creditAmount: "0", entryDate: new Date("2026-11-04T00:00:00Z") }, // inside the 7-day window
      { id: "L2", accountId: "COA1", debitAmount: "5000", creditAmount: "0", entryDate: new Date("2026-10-01T00:00:00Z") }, // settled
    ],
  });
  const posted: string[] = [];
  const reversed: string[] = [];
  let pendingApproval = false;
  let pendingReversalApproval = false;
  const appliedPayouts = new Set<string>();
  const appliedReversals = new Set<string>();
  // Idempotent per item like the accounting engine: one voucher per item, the
  // ledger moves once, and a held-for-approval voucher can post on a later call.
  const postVoucher = async (i: { payoutItemId: string; vendorId: string; amount: any }) => {
    if (!posted.includes(i.payoutItemId)) posted.push(i.payoutItemId);
    if (pendingApproval) return { voucherId: `VCH-${i.payoutItemId}`, pendingApproval: true };
    if (!appliedPayouts.has(i.payoutItemId)) {
      appliedPayouts.add(i.payoutItemId);
      const vp = db.tables.vendorPayable.find((v: any) => v.vendorId === i.vendorId);
      vp.balance = String(Number(vp.balance) - Number(i.amount));
    }
    return { voucherId: `VCH-${i.payoutItemId}`, pendingApproval: false };
  };
  const postPayoutReversal = async (i: { payoutItemId: string; vendorId: string; amount: any }) => {
    if (!reversed.includes(i.payoutItemId)) reversed.push(i.payoutItemId);
    if (pendingReversalApproval) return { voucherId: `RVCH-${i.payoutItemId}`, pendingApproval: true };
    if (!appliedReversals.has(i.payoutItemId)) {
      appliedReversals.add(i.payoutItemId);
      const vp = db.tables.vendorPayable.find((v: any) => v.vendorId === i.vendorId);
      vp.balance = String(Number(vp.balance) + Number(i.amount));
      vp.totalReversedAmount = String(Number(vp.totalReversedAmount ?? 0) + Number(i.amount));
      vp.totalReversals = Number(vp.totalReversals ?? 0) + 1;
    }
    return { voucherId: `RVCH-${i.payoutItemId}`, pendingApproval: false };
  };
  const proofKeys: string[] = [];
  const uploadProof = async ({ itemId, vendorId }: { itemId: string; vendorId: string }) => {
    const key = `payouts/${vendorId}/${itemId}/${proofKeys.length + 1}.png`;
    proofKeys.push(key);
    return { key, hash: `hash-${proofKeys.length}`, size: 12 };
  };
  const svc = createPayoutService({
    db,
    postVoucher,
    postPayoutReversal,
    uploadProof,
    signProof: async (key: string) => `https://signed.example/${encodeURIComponent(key)}`,
    now: () => NOW,
  });
  return {
    db,
    svc,
    posted,
    reversed,
    proofKeys,
    setPendingApproval: (v: boolean) => (pendingApproval = v),
    setPendingReversalApproval: (v: boolean) => (pendingReversalApproval = v),
  };
}

const rejects = (p: Promise<unknown>, status: number, code?: string) =>
  assert.rejects(p, (e: unknown) => e instanceof PayoutError && e.statusCode === status && (!code || e.code === code));

/** Draft → submit → approve with a second admin. */
async function approvedBatch(w: ReturnType<typeof world>, input: any = {}) {
  const b = await w.svc.createBatch(input, ADMIN);
  await w.svc.submitBatch(b.id, ADMIN);
  await w.svc.approveBatch(b.id, ADMIN2);
  return b;
}

test("preview and draft: only payable vendors WITH a verified account; amounts exclude the hold window; snapshots are masked", async () => {
  const { db, svc } = world();
  const pv = await svc.preview({ onlyDue: true });
  const byId = new Map(pv.rows.map((r: any) => [r.vendorId, r]));
  const v1 = byId.get("V1")!;
  assert.deepEqual([v1.eligibility.available, v1.eligibility.pendingInWindow, v1.dueOnDate], ["5000.00", "1000.00", true]);
  assert.deepEqual(byId.get("V2")!.eligibility.reasons, ["BELOW_THRESHOLD"]);
  assert.deepEqual(byId.get("V4")!.eligibility.reasons, ["NO_VERIFIED_ACCOUNT"]);
  assert.equal(v1.account.maskedNumber, "****9012");
  assert.ok(!JSON.stringify(pv).includes("123456789012"), "full account numbers never leave the service");

  const batch = await svc.createBatch({}, ADMIN);
  const items = db.tables.payoutBatchItem;
  assert.deepEqual(items.map((i: any) => [i.vendorId, i.amount, i.status]), [["V1", "5000.00", "PENDING"], ["V3", "2500.00", "PENDING"]]);
  assert.deepEqual([batch.status, batch.totalAmount, batch.vendorCount, batch.batchNumber], ["DRAFT", "7500.00", 2, "PO-20261106-001"]);
  assert.equal(items[0].paymentAccountId, "ACC1");
  assert.deepEqual([items[0].maskedNumberSnapshot, items[0].paymentMethod], ["****9012", "BANK"]);
  assert.ok(items[0].accountSnapshotHash && items[0].calculation.balance === "6000.00", "calculation snapshot kept");
  assert.ok(db.tables.payoutAuditLog.some((a: any) => a.action === "BATCH_CREATED"));
});

test("submit and approve: maker-checker, PENDING_APPROVAL → APPROVED, balance drop holds just that item, snapshot hash recorded", async () => {
  const { db, svc } = world();
  const b = await svc.createBatch({}, ADMIN);
  await rejects(svc.approveBatch(b.id, ADMIN), 409, "MAKER_CHECKER");
  const submitted = await svc.submitBatch(b.id, ADMIN);
  assert.equal(submitted.status, "PENDING_APPROVAL");
  await rejects(svc.submitBatch(b.id, ADMIN), 409, "INVALID_STATE");

  const v3 = db.tables.payoutBatchItem.find((i: any) => i.vendorId === "V3");
  db.tables.vendorPayable.find((v: any) => v.vendorId === "V3").balance = "1000"; // a refund lands before approval
  const approved = await svc.approveBatch(b.id, ADMIN2);
  assert.deepEqual(approved.held.map((h: any) => h.vendorId), ["V3"]);
  assert.equal(approved.batch.status, "APPROVED");
  assert.equal(db.tables.payoutBatchItem.find((i: any) => i.vendorId === "V3").status, "HELD");
  assert.equal(db.tables.payoutBatchItem.find((i: any) => i.vendorId === "V1").status, "APPROVED");
  assert.match(approved.batch.approvedSnapshotHash, /^[a-f0-9]{64}$/);
  assert.ok(db.tables.payoutHold.some((h: any) => h.itemId === v3.id && h.status === "ACTIVE" && h.source === "SYSTEM"));
  await rejects(svc.approveBatch(b.id, ADMIN2), 409, "INVALID_STATE");
  assert.equal(db.tables.payoutBatch[0].vendorCount, 1, "held items are excluded from the batch totals");
});

test("mark paid: transfer reference + trxId + a receipt file (or a ≥15-char waiver); voucher and counters happen once; batch closes", async () => {
  const w = world();
  const { db, svc, posted, setPendingApproval } = w;
  await approvedBatch(w);
  const v1 = db.tables.payoutBatchItem.find((i: any) => i.vendorId === "V1");
  const v3 = db.tables.payoutBatchItem.find((i: any) => i.vendorId === "V3");

  await rejects(svc.markItemPaid(v1.id, { reference: "BANK-1" }, ADMIN), 400, "VALIDATION"); // no trxId
  await rejects(svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1" }, ADMIN), 400, "PROOF_REQUIRED");
  await rejects(svc.markItemPaid(v1.id, { reference: "x", trxId: "TRX-1" }, ADMIN), 400, "VALIDATION");

  const proof = await svc.addProof(v1.id, { type: "RECEIPT_IMAGE", file: Buffer.from("png"), mimeType: "image/png", filename: "receipt.png" }, ADMIN);
  assert.deepEqual([proof.type, proof.hasFile, proof.trxId], ["RECEIPT_IMAGE", true, null]);
  const signed = await svc.proofSignedUrl(proof.id);
  assert.match(signed.url, /^https:\/\/signed\.example\//);
  assert.equal(signed.expiresIn, 600);

  setPendingApproval(true);
  await rejects(svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1" }, ADMIN), 409, "VOUCHER_PENDING_APPROVAL");
  assert.equal(db.tables.payoutBatchItem.find((i: any) => i.id === v1.id).status, "APPROVED", "a held voucher doesn't mark the item paid");
  setPendingApproval(false);

  const paid = await svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1", method: "BANK_TRANSFER" }, ADMIN);
  assert.deepEqual([paid.duplicate, paid.item.status, paid.item.maskedNumberSnapshot], [false, "PAID", "****9012"]);
  const again = await svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1" }, ADMIN);
  assert.equal(again.duplicate, true);
  assert.deepEqual(posted, [v1.id], "the voucher is posted once");

  const vp = db.tables.vendorPayable.find((v: any) => v.vendorId === "V1");
  assert.deepEqual([vp.balance, vp.totalPaid, vp.totalPayouts], ["1000", "5000", 1]);
  assert.ok(db.tables.payoutItemProof.some((p: any) => p.itemId === v1.id && p.type === "TRX_ID" && p.trxId === "TRX-1"));
  assert.ok(db.tables.payoutTransaction.some((t: any) => t.itemId === v1.id && t.event === "CONFIRMED" && t.verificationLevel === "RECORDED_ONLY"));
  assert.ok(db.tables.notification.some((n: any) => n.targetId === "V1"));
  assert.equal(db.tables.payoutBatch[0].status, "PARTIALLY_PAID");

  const detail = await svc.getItem(v1.id);
  assert.equal(detail.proofs.length, 2);
  assert.ok(detail.transactions.some((t: any) => t.event === "CONFIRMED"));
  const tx = await svc.listTransactions({ event: "CONFIRMED" });
  assert.equal(tx.total, 1);

  // Waiver path: no proof, but a long enough reason, recorded on the item.
  await rejects(svc.markItemPaid(v3.id, { reference: "BANK-2", waiverReason: "too short" }, ADMIN), 400, "VALIDATION");
  const waived = await svc.markItemPaid(v3.id, { reference: "BANK-2", waiverReason: "Bank portal shows success but the receipt download is broken" }, ADMIN);
  assert.deepEqual([waived.item.status, waived.item.paidWithoutProof, Boolean(waived.item.paidWithoutProofReason)], ["PAID", true, true]);
  assert.equal(db.tables.payoutBatch[0].status, "PAID");
});

test("export: approved only, hash recorded, masked by default and full numbers only when allowed", async () => {
  const w = world();
  const { db, svc } = w;
  const b = await approvedBatch(w);
  const out = await svc.exportBatch(b.id, ADMIN, { fullNumbers: false });
  assert.ok(Buffer.isBuffer(out.buffer) && out.buffer.length > 0);
  assert.match(out.hash, /^[a-f0-9]{64}$/);
  assert.equal(out.fileName, "payout-batch-PO-20261106-001.xlsx");
  const row = db.tables.payoutBatch[0];
  assert.deepEqual([row.status, row.exportedById, row.exportFormat, row.exportFileHash, row.exportedAt instanceof Date], ["EXPORTED", "U_ADMIN", "xlsx", out.hash, true]);
  assert.ok(db.tables.payoutAuditLog.some((a: any) => a.action === "BATCH_EXPORTED"));
  await rejects(svc.exportBatch(b.id, ADMIN, {}), 409, "INVALID_STATE");
  await rejects(svc.approveBatch(b.id, ADMIN2), 409, "INVALID_STATE", "approved membership is immutable");

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(out.buffer as any);
  const sheet = wb.getWorksheet("Payout batch")!;
  assert.deepEqual([2, 3].map((r) => String(sheet.getRow(r).getCell(6).value)), ["****9012", "****7666"]);

  const accounts = new Map(db.tables.vendorPaymentAccount.map((a: any) => [a.id, a]));
  const items = db.tables.payoutBatchItem.map((i: any) => ({ ...i, vendor: { storeName: i.vendorId } }));
  const batchData = { batchNumber: "X", status: "APPROVED", scheduledFor: NOW, totalAmount: "7500.00", items } as any;
  const masked = await buildBatchWorkbook(batchData, accounts, false);
  const full = await buildBatchWorkbook(batchData, accounts, true);
  assert.notEqual(masked.hash, full.hash);
  const wbFull = new ExcelJS.Workbook();
  await wbFull.xlsx.load(full.buffer as any);
  assert.equal(String(wbFull.getWorksheet("Payout batch")!.getRow(2).getCell(6).value), "123456789012");
});

test("fail then bank-confirmed reversal: the balance is restored by the dedicated reversal, never by the generic voucher", async () => {
  const w = world();
  const { db, svc, posted, reversed, setPendingReversalApproval } = w;
  const b = await approvedBatch(w, { vendorIds: ["V1"] });
  const v1 = db.tables.payoutBatchItem[0];
  await svc.addProof(v1.id, { type: "RECEIPT_PDF", file: Buffer.from("%PDF"), mimeType: "application/pdf", filename: "slip.pdf" }, ADMIN);
  await svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1" }, ADMIN);
  assert.equal(db.tables.vendorPayable.find((v: any) => v.vendorId === "V1").balance, "1000");

  assert.deepEqual([(await svc.failItem(v1.id, { reason: "Bank returned the transfer", failureCode: "ACCOUNT_CLOSED" }, ADMIN)).status, db.tables.payoutBatch[0].status], ["FAILED", "FAILED"]);
  await rejects(svc.confirmReversal(v1.id, { reason: "no" }, ADMIN), 400, "VALIDATION");
  setPendingReversalApproval(true);
  await rejects(svc.confirmReversal(v1.id, { reason: "Bank confirmed return" }, ADMIN), 409, "VOUCHER_PENDING_APPROVAL");
  assert.equal(db.tables.payoutBatchItem[0].status, "FAILED");
  setPendingReversalApproval(false);

  const rev = await svc.confirmReversal(v1.id, { reason: "Bank confirmed the return", reference: "RET-9" }, ADMIN);
  assert.deepEqual([rev.item.status, rev.voucherId], ["REVERSED", `RVCH-${v1.id}`]);
  assert.deepEqual([posted, reversed], [[v1.id], [v1.id]], "one payout voucher, one dedicated reversal voucher");
  const vp = db.tables.vendorPayable.find((v: any) => v.vendorId === "V1");
  assert.deepEqual([vp.balance, vp.totalReversedAmount, vp.totalReversals, vp.totalPaid], ["6000", "5000", 1, "5000"]);
  const row = db.tables.payoutReversal[0];
  assert.deepEqual([row.itemId, row.reason, row.reversalReference, row.voucherId], [v1.id, "Bank confirmed the return", "RET-9", `RVCH-${v1.id}`]);
  assert.ok(db.tables.payoutTransaction.some((t: any) => t.itemId === v1.id && t.event === "REVERSED"));
  assert.equal(db.tables.payoutBatch[0].status, "FAILED");
  await rejects(svc.confirmReversal(v1.id, { reason: "again please" }, ADMIN), 409, "INVALID_STATE");
});

test("hold and resume: the old item is cancelled into a DIFFERENT open batch, the hold is released, one transaction", async () => {
  const { db, svc } = world();
  const b1 = await svc.createBatch({ vendorIds: ["V1"] }, ADMIN);
  const oldId = db.tables.payoutBatchItem[0].id;
  await svc.holdItem(oldId, "Bank details check", ADMIN);
  assert.equal(db.tables.payoutBatchItem[0].status, "HELD");
  assert.ok(db.tables.payoutHold.some((h: any) => h.itemId === oldId && h.status === "ACTIVE" && h.source === "MANUAL"));
  await rejects(svc.resumeItem(oldId, ADMIN, { batchId: b1.id }), 409, "SAME_BATCH");

  const b2 = await svc.createBatch({ vendorIds: ["V3"] }, ADMIN);
  const res = await svc.resumeItem(oldId, ADMIN, { batchId: b2.id });
  assert.equal(res.targetBatchId, b2.id);
  const oldItem = db.tables.payoutBatchItem.find((i: any) => i.id === oldId);
  const newItem = db.tables.payoutBatchItem.find((i: any) => i.id === res.newItem.id);
  assert.deepEqual([oldItem.status, oldItem.heldReason], ["CANCELLED", `RELEASED_INTO:${db.tables.payoutBatch.find((b: any) => b.id === b2.id).batchNumber}`]);
  assert.deepEqual([newItem.status, newItem.batchId, newItem.resumedFromItemId, newItem.amount], ["PENDING", b2.id, oldId, "5000.00"]);
  assert.deepEqual([newItem.maskedNumberSnapshot, newItem.paymentAccountId], ["****9012", "ACC1"]);
  const hold = db.tables.payoutHold.find((h: any) => h.itemId === oldId);
  assert.deepEqual([hold.status, hold.releasedIntoBatchId, hold.releaseNote], ["RELEASED", b2.id, "Released into another batch"]);
  assert.equal(db.tables.payoutBatch.find((b: any) => b.id === b1.id).status, "CANCELLED");
  assert.ok(db.tables.payoutAuditLog.some((a: any) => a.action === "ITEM_RESUMED"));

  // No target supplied: a fresh DRAFT batch is created for the resumed item.
  const w2 = world();
  const solo = await w2.svc.createBatch({ vendorIds: ["V1"] }, ADMIN);
  const soloItem = w2.db.tables.payoutBatchItem[0].id;
  await w2.svc.holdItem(soloItem, "Bank details check", ADMIN);
  const auto = await w2.svc.resumeItem(soloItem, ADMIN);
  assert.notEqual(auto.targetBatchId, solo.id);
  const autoBatch = w2.db.tables.payoutBatch.find((b: any) => b.id === auto.targetBatchId);
  assert.deepEqual([autoBatch.status, autoBatch.vendorCount], ["DRAFT", 1]);
  assert.equal(w2.db.tables.payoutBatchItem.find((i: any) => i.id === auto.newItem.id).resumedFromItemId, soloItem);
});

test("cycle settings and auto-propose: one PENDING_APPROVAL system batch per (cycle, periodKey), idempotent, never approved or paid", async () => {
  const off = world();
  assert.equal(await off.svc.runAutoPropose(NOW), 0, "autoPropose is off by default");

  const on = world({ policy: { autoPropose: true } });
  await on.svc.setCycleSetting("DAILY", { active: true, runTimeLocal: "09:00", reason: "Enable daily payouts for fast-moving vendors" }, ADMIN);
  await on.svc.setRule("V1", { cycle: "DAILY" }, ADMIN);
  assert.equal(await on.svc.runAutoPropose(NOW), 2, "WEEKLY for V3, DAILY for V1");
  const batches = on.db.tables.payoutBatch;
  assert.deepEqual(
    batches.map((b: any) => [b.cycle, b.periodKey, b.status, b.systemCreated, b.createdById]).sort(),
    [["DAILY", "D-2026-11-06", "PENDING_APPROVAL", true, "U_SYS"], ["WEEKLY", "W-2026-45", "PENDING_APPROVAL", true, "U_SYS"]],
  );
  assert.equal(await on.svc.runAutoPropose(NOW), 0, "idempotent per (cycle, periodKey)");
  assert.equal(on.posted.length, 0, "auto mode never pays");
  assert.ok(on.db.tables.payoutBatch.every((b: any) => b.approvedById === undefined || b.approvedById === null), "auto mode never approves");

  const settings = await on.svc.getCycleSettings();
  assert.equal(settings.cycles.length, 6);
  assert.deepEqual(settings.cycles.find((c: any) => c.cycle === "DAILY"), { cycle: "DAILY", active: true, runWeekday: null, runMonthDay: null, runTimeLocal: "09:00", cutoffTimeLocal: null, minThreshold: null, holdDays: null, lastChangeReason: "Enable daily payouts for fast-moving vendors" });
  const monthly = await on.svc.setCycleSetting("MONTHLY", { active: true, runMonthDay: 10, minThreshold: 2000, holdDays: 3, reason: "Monthly cycle tuned after finance review meeting" }, ADMIN);
  assert.deepEqual([monthly.active, monthly.runMonthDay, monthly.minThreshold, monthly.holdDays, monthly.lastChangeReason], [true, 10, "2000.00", 3, "Monthly cycle tuned after finance review meeting"]);
  await rejects(on.svc.setCycleSetting("HOURLY", {}, ADMIN), 400, "VALIDATION");
  await rejects(on.svc.setCycleSetting("DAILY", { active: false }, ADMIN), 400, "VALIDATION");
  await rejects(on.svc.setCycleSetting("DAILY", { active: false, reason: "too short" }, ADMIN), 400, "VALIDATION");
  await rejects(on.svc.setPolicy({ holdAll: true }, ADMIN), 400, "VALIDATION");
  const pol = await on.svc.setPolicy({ holdAll: true, reason: "Emergency hold while investigating payout discrepancy" }, ADMIN);
  assert.equal(pol.holdAll, true);
});

test("payout accounts: PENDING_VERIFICATION → admin verify, one default, verified identity immutable, card refused", async () => {
  const { db, svc } = world();
  const acc = await svc.createAccount("V1", { type: "MOBILE_BANKING", mobileProvider: "BKASH", walletNumber: "01712345678" }, ADMIN);
  assert.deepEqual([acc.status, acc.maskedNumber, acc.isPayoutDefault, acc.usable], ["PENDING_VERIFICATION", "****5678", false, false]);
  await rejects(svc.makeAccountDefault("V1", acc.id, ADMIN), 409, "ACCOUNT_UNVERIFIED");
  const verified = await svc.verifyAccount(acc.id, { note: "Checked against KYC" }, ADMIN);
  assert.deepEqual([verified.status, verified.isPayoutDefault, verified.usable], ["VERIFIED", false, true], "the existing default stays the default");
  await rejects(svc.updateAccount("V1", acc.id, { type: "MOBILE_BANKING", mobileProvider: "BKASH", walletNumber: "01799999999" }, ADMIN), 409, "VERIFIED_IMMUTABLE");
  assert.equal((await svc.updateAccount("V1", acc.id, { label: "Main wallet" }, ADMIN)).label, "Main wallet");
  await svc.makeAccountDefault("V1", acc.id, ADMIN);
  assert.deepEqual(db.tables.vendorPaymentAccount.filter((a: any) => a.vendorId === "V1" && a.isPayoutDefault).map((a: any) => a.id), [acc.id]);
  await rejects(svc.createAccount("V1", { type: "CARD" }, ADMIN), 400, "VALIDATION");
  await rejects(svc.createAccount("V1", { type: "BANK", bankBranchId: "BR1", accountName: "Alpha Traders", accountNumber: "123456789012" }, ADMIN), 409, "DUPLICATE_ACCOUNT");
  assert.ok(db.tables.payoutAuditLog.some((a: any) => a.action === "ACCOUNT_VERIFIED"));
  const queue = await svc.listAllAccounts({ status: "VERIFIED" });
  assert.equal(queue.total, 4);
  assert.ok(queue.rows.every((r: any) => r.status === "VERIFIED"));
});

test("vendor summary and statement: only the vendor's own figures; the admin hold reason never leaks", async () => {
  const w = world();
  const { db, svc } = w;
  const s1 = await svc.vendorSummary("V1");
  assert.deepEqual([s1.totalBalance, s1.available, s1.pending, s1.inProcess, s1.status], ["6000.00", "5000.00", "1000.00", "0.00", "ELIGIBLE"]);
  assert.deepEqual([s1.payoutAccount.maskedNumber, s1.payoutAccount.isDefault, s1.schedule.cycle], ["****9012", true, "WEEKLY"]);
  assert.ok(!JSON.stringify(s1).includes("123456789012"), "no full numbers on the vendor side");
  const s4 = await svc.vendorSummary("V4");
  assert.deepEqual([s4.status, s4.payoutAccount], ["ACCOUNT_UNVERIFIED", null]);

  await approvedBatch(w, { vendorIds: ["V1"] });
  const v1 = db.tables.payoutBatchItem[0];
  await svc.addProof(v1.id, { type: "BANK_SLIP", file: Buffer.from("png"), mimeType: "image/png", filename: "slip.png" }, ADMIN);
  await svc.markItemPaid(v1.id, { reference: "BANK-1", trxId: "TRX-1" }, ADMIN);

  const st = await svc.vendorStatement("V1");
  assert.equal(st.total, 1);
  assert.deepEqual([st.rows[0].amount, st.rows[0].status, st.rows[0].maskedNumber, st.rows[0].batch], ["5000.00", "PAID", "****9012", "PO-20261106-001"]);
  assert.deepEqual([st.totals.paid, st.totals.reversed], ["5000.00", "0.00"]);
  const exp = await svc.vendorStatementExport("V1", {});
  assert.ok(exp.buffer.length > 0);
  assert.match(exp.hash, /^[a-f0-9]{64}$/);
  assert.match(exp.fileName, /^payout-statement-V1-/);
  assert.equal((await svc.vendorStatement("V3")).total, 0, "vendors never see another vendor's rows");
});

test("routes: payout module always on, admin-only management, owner-only vendor side, legacy processor stays off", () => {
  const routes = readFileSync(new URL("../src/modules/payouts/payout.routes.ts", import.meta.url), "utf8");
  assert.ok(!/featureGate|PAYOUT_DISABLED/.test(routes), "no feature gate: the module is always on");
  assert.match(routes, /r\.use\(authenticateUser, authorizeRoles\("ADMIN"\)\)/);
  assert.match(routes, /r\.use\(authenticateUser, requireVendorOwner\)/);
  assert.match(routes, /canViewSensitive\(req\)/, "the export asks the allowlist before including full numbers");
  assert.match(routes, /canWaiveProof\(req\)/, "a proof waiver is only honoured for an explicitly granted admin");
  assert.ok(!/vendorId/.test(routes.slice(routes.indexOf("createVendorPayoutRouter"))), "the vendor router never reads a vendor id from the request");

  const jobs = readFileSync(new URL("../src/modules/payouts/payout.jobs.ts", import.meta.url), "utf8");
  assert.ok(!/payoutBatchEnabled/.test(jobs), "the auto-propose job is not flag-gated");

  const legacy = readFileSync(new URL("../src/routes/payout.routes.ts", import.meta.url), "utf8");
  assert.match(legacy, /410/);
  const svc = readFileSync(new URL("../src/modules/payouts/payout.service.ts", import.meta.url), "utf8");
  assert.ok(!/subscriptionPayment/.test(svc), "payouts never read subscription billing");
});
