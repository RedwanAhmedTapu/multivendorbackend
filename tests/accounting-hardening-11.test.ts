// tests/accounting-hardening-11.test.ts
//
// Accounting hardening 11.1–11.6, DB-free through the in-memory Prisma fake:
//   11.1 a reversal must not inflate VendorPayable.totalPayable
//   11.2 a reversed SALES voucher must not count as an order / last sale
//   11.3 mirror creation + posting + marking the original REVERSED + audit
//        happen in ONE transaction with a deterministic idempotency key
//   11.4 order-cancel reversals keep the system ledger actor and record the
//        real initiator (onBehalfOfUserId / actorSource)
//   11.5 reverseVoucher asserts ADMIN inside the service
//   11.6 "not yours" answers with the same 404 as "not found"
//
// Run with: npx tsx --test tests/accounting-hardening-11.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AccountingService } from "../src/services/accounting.services.ts";
import { AccountingController } from "../src/controllers/accounting.controller.ts";
import { createFakeBillingDb } from "./support/fake-billing-db.ts";

const NOW = new Date("2026-11-06T04:00:00Z");

// ── worlds ──────────────────────────────────────────────────────────────────

/** A posted vendor voucher plus the COA and payable cache it touches. */
function world(voucherType: "SALES" | "RECEIPT", receivableDelta: "debit" | "credit") {
  const amount = "500";
  const receivable = receivableDelta === "debit"
    ? { debitAmount: amount, creditAmount: "0" }
    : { debitAmount: "0", creditAmount: amount };
  const counter = receivableDelta === "debit"
    ? { debitAmount: "0", creditAmount: amount }
    : { debitAmount: amount, creditAmount: "0" };
  const db = createFakeBillingDb({
    user: [
      { id: "U_ADMIN", role: "ADMIN", vendorId: null },
      { id: "U_EMP", role: "EMPLOYEE", vendorId: null },
      { id: "U_SYS", role: "EMPLOYEE", vendorId: null },
    ],
    chartOfAccount: [
      { id: "RECV1", entityType: "VENDOR", entityId: "V1", accountClass: "ASSET", name: "Receivable from Platform", isActive: true },
      { id: "COUNTER1", entityType: "VENDOR", entityId: "V1", accountClass: "ASSET", name: "Cash at Bank Account", isActive: true },
    ],
    vendorPayable: [
      { id: "VP1", vendorId: "V1", balance: "1000", totalPayable: "1000", totalPaid: "0", totalPayouts: 0, totalSales: "1000", totalOrders: 3, totalReversedAmount: "0", totalReversals: 0, lastSaleAt: new Date("2026-10-01T00:00:00Z") },
    ],
    voucher: [
      {
        id: "ORIG1",
        voucherNumber: "SAL26100001",
        voucherType,
        entityType: "VENDOR",
        entityId: "V1",
        vendorId: "V1",
        narration: "Original entry",
        status: "POSTED",
        isLocked: false,
        isReversed: false,
        voucherDate: NOW,
        idempotencyKey: `SEED:${voucherType}`,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    ledgerEntry: [
      { id: "L1", voucherId: "ORIG1", accountId: "RECV1", ...receivable, entryDate: NOW, entityType: "VENDOR", entityId: "V1" },
      { id: "L2", voucherId: "ORIG1", accountId: "COUNTER1", ...counter, entryDate: NOW, entityType: "VENDOR", entityId: "V1" },
    ],
  });
  const svc = new AccountingService();
  return { db, svc };
}

function mirrorWorld() {
  const db = createFakeBillingDb({
    user: [{ id: "U_ADMIN", role: "ADMIN", vendorId: null }],
    chartOfAccount: [
      { id: "RECV1", entityType: "VENDOR", entityId: "V1", accountClass: "ASSET", name: "Receivable from Platform", isActive: true },
    ],
    vendorPayable: [
      { id: "VP1", vendorId: "V1", balance: "1000", totalPayable: "1000", totalPaid: "0", totalPayouts: 0, totalSales: "1000", totalOrders: 3, totalReversedAmount: "0", totalReversals: 0, lastSaleAt: new Date("2026-10-01T00:00:00Z") },
    ],
    voucher: [
      {
        id: "REV1",
        voucherNumber: "REC26100002",
        voucherType: "RECEIPT",
        entityType: "VENDOR",
        entityId: "V1",
        vendorId: "V1",
        narration: "REVERSAL: original",
        status: "DRAFT",
        isLocked: false,
        isReversed: false,
        reversalOfId: "ORIG1",
        voucherDate: NOW,
        idempotencyKey: "VOUCHER_REVERSAL:ORIG1",
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    voucherDraftEntry: [
      { id: "D1", voucherId: "REV1", accountId: "RECV1", debitAmount: "500", creditAmount: "0" },
      { id: "D2", voucherId: "REV1", accountId: "BANK1", debitAmount: "0", creditAmount: "500" },
    ],
  });
  return { db, svc: new AccountingService() };
}

const payable = (db: any) => db.tables.vendorPayable.find((v: any) => v.vendorId === "V1");

// ── 11.1 / 11.2 ────────────────────────────────────────────────────────────

test("11.1 a reversal mirror does not inflate totalPayable; it accrues to the reversal counters", async () => {
  const { db, svc } = mirrorWorld();
  await svc.postVoucher("REV1", "U_ADMIN", db);
  const vp = payable(db);
  assert.equal(vp.balance, "1500", "the ledger-derived balance is restored");
  assert.equal(vp.totalPayable, "1000", "lifetime payable is unchanged");
  assert.equal(vp.totalReversedAmount, "500");
  assert.equal(vp.totalReversals, 1);
  assert.equal(db.tables.voucher.find((v: any) => v.id === "REV1").status, "POSTED");
});

test("11.2 a reversed SALES voucher is not counted as a sale or last sale", async () => {
  const { db, svc } = world("SALES", "debit"); // the mirror credits the receivable
  const before = payable(db);
  const lastSaleAt = before.lastSaleAt;
  const first = db.tables.ledgerEntry.length;
  const out = await svc.performVoucherReversal("ORIG1", "Wrongly booked sale", { actorUserId: "U_ADMIN", db });
  const vp = payable(db);
  assert.equal(vp.balance, "500", "the sale is taken back out of the balance");
  assert.equal(vp.totalPayable, "1000", "lifetime payable is unchanged");
  assert.equal(vp.totalSales, "1000", "sales total is unchanged");
  assert.equal(vp.totalOrders, 3, "no phantom order");
  assert.equal(vp.lastSaleAt, lastSaleAt, "last sale timestamp is unchanged");
  assert.equal(db.tables.ledgerEntry.length, first + 2, "exactly the two mirror lines posted");
  assert.equal(out.reversalVoucher.length > 0, true);
});

// ── 11.3 ────────────────────────────────────────────────────────────────────

test("11.3 reversal is one transaction: mirror carries reversalOfId + a deterministic key, original claimed", async () => {
  const { db, svc } = world("SALES", "debit");
  const out = await svc.performVoucherReversal("ORIG1", "Duplicate charge", { actorUserId: "U_ADMIN", db });
  const orig = db.tables.voucher.find((v: any) => v.id === "ORIG1");
  const mirror = db.tables.voucher.find((v: any) => v.id === out.reversalVoucher);
  assert.deepEqual([orig.status, orig.isReversed, orig.reversedById], ["REVERSED", true, out.reversalVoucher]);
  assert.deepEqual([mirror.status, mirror.reversalOfId, mirror.idempotencyKey], ["POSTED", "ORIG1", "VOUCHER_REVERSAL:ORIG1"]);
  assert.equal(mirror.voucherType, "SALES", "the mirror keeps the original type");
  const lines = db.tables.ledgerEntry.filter((e: any) => e.voucherId === mirror.id);
  assert.deepEqual(
    lines.map((e: any) => [e.accountId, e.debitAmount, e.creditAmount]).sort(),
    [["COUNTER1", "500", "0"], ["RECV1", "0", "500"]],
  );
  const audit = db.tables.accountingAudit.find((a: any) => a.action === "REVERSE" && a.entityId === "ORIG1");
  assert.deepEqual([audit.userId, audit.actorSource, audit.newData.reversalVoucherId], ["U_ADMIN", "ADMIN", mirror.id]);

  // Reversing a reversal is refused.
  await assert.rejects(() => svc.performVoucherReversal(mirror.id, "again", { actorUserId: "U_ADMIN", db }), /reversal voucher cannot be reversed/i);
});

test("11.3 a failure while posting the mirror rolls everything back (never leaves the balance moved)", async () => {
  const { db, svc } = world("SALES", "debit");
  const broken = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === "$transaction") {
        return async (fn: (tx: any) => Promise<any>) =>
          (db as any).$transaction((tx: any) =>
            fn(new Proxy({}, {
              get(_tt, p: string) {
                if (p === "ledgerEntry") return { ...tx.ledgerEntry, create: async () => { throw new Error("ledger write failed"); } };
                return (tx as any)[p];
              },
            })));
      }
      return (db as any)[prop];
    },
  });
  await assert.rejects(() => svc.performVoucherReversal("ORIG1", "Bank says no", { actorUserId: "U_ADMIN", db: broken }), /ledger write failed/);
  const orig = db.tables.voucher.find((v: any) => v.id === "ORIG1");
  assert.deepEqual([orig.status, orig.isReversed], ["POSTED", false]);
  assert.ok(!db.tables.voucher.some((v: any) => v.idempotencyKey === "VOUCHER_REVERSAL:ORIG1"), "no orphan mirror");
  assert.equal(payable(db).balance, "1000", "no money moved");
  assert.ok(!(db.tables.accountingAudit ?? []).some((a: any) => a.action === "REVERSE"));
});

test("11.3 a second reversal of the same voucher is refused", async () => {
  const { db, svc } = world("SALES", "debit");
  await svc.performVoucherReversal("ORIG1", "first", { actorUserId: "U_ADMIN", db });
  await assert.rejects(() => svc.performVoucherReversal("ORIG1", "second", { actorUserId: "U_ADMIN", db }), /Already reversed/);
  assert.equal(db.tables.voucher.filter((v: any) => v.reversalOfId === "ORIG1").length, 1);
});

test("11.3 payout vouchers stay refused by the generic reversal", async () => {
  const { db, svc } = world("SALES", "debit");
  (db.tables.payoutBatchItem ??= []).push({ id: "ITEM1", voucherId: "ORIG1", batchId: "B1", vendorId: "V1", status: "PAID" });
  await assert.rejects(() => svc.performVoucherReversal("ORIG1", "x", { actorUserId: "U_ADMIN", db }), /payout reversal flow/);
  assert.equal(payable(db).balance, "1000");
});

// ── 11.4 ────────────────────────────────────────────────────────────────────

test("11.4 a system-actor reversal records the real initiator on the audit row", async () => {
  const { db, svc } = world("SALES", "debit");
  await svc.performVoucherReversal("ORIG1", "Customer cancelled before delivery", {
    actorUserId: "U_SYS",
    initiatorUserId: "U_ADMIN",
    source: "ORDER_CANCEL",
    db,
  });
  const audit = db.tables.accountingAudit.find((a: any) => a.action === "REVERSE");
  assert.deepEqual([audit.userId, audit.onBehalfOfUserId, audit.actorSource], ["U_SYS", "U_ADMIN", "ORDER_CANCEL"]);
  assert.equal(db.tables.voucher.find((v: any) => v.id === "ORIG1").status, "REVERSED");
});

test("11.4 the order-cancel path passes the initiator and keeps the system ledger actor", () => {
  const src = readFileSync(new URL("../src/services/order-accounting.service.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function reverseEvent0aForOrder"));
  const body = fn.slice(0, fn.indexOf("\n}"));
  assert.match(body, /performVoucherReversal\(/);
  assert.match(body, /actorUserId: await systemActorId\(\)/);
  assert.match(body, /initiatorUserId: initiatorUserId \?\? null/);
  assert.match(body, /source: "ORDER_CANCEL"/);
  assert.ok(!/reverseVoucher\(/.test(body), "the generic reversal is not used by the order path");
});

// ── 11.5 ────────────────────────────────────────────────────────────────────

test("11.5 reverseVoucher asserts ADMIN inside the service", async () => {
  const { db, svc } = world("SALES", "debit");
  await assert.rejects(() => svc.reverseVoucher("ORIG1", "x", "U_EMP", db), /only an ADMIN/);
  await assert.rejects(() => svc.reverseVoucher("ORIG1", "x", "U_MISSING", db), /Unauthorized/);
  assert.equal(payable(db).balance, "1000", "a refused actor moves nothing");
  const out = await svc.reverseVoucher("ORIG1", "Admin correction", "U_ADMIN", db);
  assert.equal(db.tables.voucher.find((v: any) => v.id === out.reversalVoucher).status, "POSTED");
  assert.equal(payable(db).balance, "500");
});

// ── 11.6 ────────────────────────────────────────────────────────────────────

test("11.6 a vendor reading another vendor's voucher gets the same 404 as a missing one", async () => {
  const controller = new AccountingController();
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const original = AccountingService.prototype.getVoucherById;
  try {
    (AccountingService.prototype as any).getVoucherById = async (id: string) =>
      id === "MISSING" ? null : { id, vendorId: "V_OTHER" };
    const req: any = { params: { id: "VCH1" }, user: { role: "VENDOR", vendorId: "V_MINE" } };
    await controller.getVoucher(req, res);
    assert.deepEqual([res.statusCode, res.body?.message], [404, "Voucher not found"]);
    const missing: any = { params: { id: "MISSING" }, user: { role: "VENDOR", vendorId: "V_MINE" } };
    res.statusCode = 200;
    res.body = undefined;
    await controller.getVoucher(missing, res);
    assert.deepEqual([res.statusCode, res.body?.message], [404, "Voucher not found"]);
  } finally {
    (AccountingService.prototype as any).getVoucherById = original;
  }
});
