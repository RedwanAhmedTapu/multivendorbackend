// tests/accounting-coa-guards.test.ts
//
// Chart-of-accounts guardrails (DB-free, in-memory Prisma fake):
//   G1 system accounts are read-only — every update path rejects them
//   G2 custom accounts referenced by a LOCKED voucher: content edits blocked,
//      status toggle still allowed (history is never altered)
//   G3 custom accounts referenced only by UNLOCKED vouchers remain editable
//   G4 manual vouchers reject inactive / wrong-entity / unknown accounts;
//      isAuto and reversal mirrors are exempt
//   G5 posting a DRAFT voucher fails when an account was deactivated after
//      the draft was created (reversal mirrors exempt)
//
// Run with: npx tsx --test tests/accounting-coa-guards.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountingService } from "../src/services/accounting.services.ts";
import { createFakeBillingDb } from "./support/fake-billing-db.ts";

const NOW = new Date("2026-12-12T04:00:00Z");

function makeService() {
  const svc = new AccountingService() as any;
  svc.validateEntityAccess = async () => {};
  svc.createAuditLog = async () => {};
  return svc;
}

const ACCOUNTS = [
  { id: "SYS1", code: "1000", name: "Cash", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: true, canDelete: false, isActive: true },
  { id: "CUST1", code: "1010", name: "Petty Cash", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: false, canDelete: true, isActive: true },
  { id: "CUST2", code: "1020", name: "Old Wallet", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: false, canDelete: true, isActive: true },
  { id: "CUST3", code: "1030", name: "Spare Safe", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: false, canDelete: true, isActive: true },
  { id: "PLAT1", code: "9000", name: "Platform Cash", accountClass: "ASSET", entityType: "PLATFORM", entityId: null, isSystem: true, canDelete: false, isActive: true },
];

function world() {
  return createFakeBillingDb({
    chartOfAccount: ACCOUNTS.map((a) => ({ ...a })),
    voucher: [
      { id: "VLOCK", voucherNumber: "V001", voucherType: "JOURNAL", entityType: "VENDOR", entityId: "V1", status: "POSTED", isLocked: true, isReversed: false, reversalOfId: null, voucherDate: NOW, createdAt: NOW, updatedAt: NOW },
      { id: "VOPEN", voucherNumber: "V002", voucherType: "JOURNAL", entityType: "VENDOR", entityId: "V1", status: "POSTED", isLocked: false, isReversed: false, reversalOfId: null, voucherDate: NOW, createdAt: NOW, updatedAt: NOW },
    ],
    ledgerEntry: [
      { id: "L1", voucherId: "VLOCK", accountId: "CUST1", debitAmount: "10", creditAmount: "0", entityType: "VENDOR", entityId: "V1", entryDate: NOW },
      { id: "L2", voucherId: "VOPEN", accountId: "CUST2", debitAmount: "10", creditAmount: "0", entityType: "VENDOR", entityId: "V1", entryDate: NOW },
    ],
  });
}

const rejects = (p: Promise<any>, re: RegExp) => assert.rejects(p, re);

// ── G1: system accounts are read-only ───────────────────────────────────────

test("G1a system account rejects content edit", async () => {
  const db = world();
  const svc = makeService();
  await rejects(svc.updateChartOfAccount("SYS1", { name: "Renamed" }, "U1", db), /System accounts cannot be modified/);
});

test("G1b system account allows status toggle but not content edit", async () => {
  const db = world();
  const svc = makeService();
  // Status-only updates are permitted even on system accounts — they never
  // alter identity, code, hierarchy or posted history.
  const updated = await svc.updateChartOfAccount("SYS1", { isActive: false }, "U1", db);
  assert.equal(updated.isActive, false);
  const back = await svc.updateChartOfAccount("SYS1", { isActive: true }, "U1", db);
  assert.equal(back.isActive, true);
  // …but a mixed payload (status + content) is still rejected.
  await rejects(
    svc.updateChartOfAccount("SYS1", { isActive: false, name: "Renamed" }, "U1", db),
    /System accounts cannot be modified/,
  );
});

test("G1c canDelete=false custom account allows status toggle only", async () => {
  const db = world();
  db.tables.chartOfAccount.push({
    id: "PROT1", code: "2000", name: "Protected", accountClass: "LIABILITY", entityType: "VENDOR", entityId: "V1",
    isSystem: false, canDelete: false, isActive: true,
  });
  const svc = makeService();
  const updated = await svc.updateChartOfAccount("PROT1", { isActive: false }, "U1", db);
  assert.equal(updated.isActive, false);
  await rejects(svc.updateChartOfAccount("PROT1", { name: "Renamed" }, "U1", db), /cannot be modified/);
});

// ── G2/G3: locked-voucher restriction applies to content edits only ────────

test("G2a account referenced by a LOCKED voucher rejects content edit", async () => {
  const db = world();
  const svc = makeService();
  await rejects(svc.updateChartOfAccount("CUST1", { name: "New Name" }, "U1", db), /locked vouchers/i);
});

test("G2b same account still allows Activate/Deactivate", async () => {
  const db = world();
  const svc = makeService();
  const updated = await svc.updateChartOfAccount("CUST1", { isActive: false }, "U1", db);
  assert.equal(updated.isActive, false);
  const back = await svc.updateChartOfAccount("CUST1", { isActive: true }, "U1", db);
  assert.equal(back.isActive, true);
});

test("G3 unlocked-voucher account remains editable", async () => {
  const db = world();
  const svc = makeService();
  const updated = await svc.updateChartOfAccount("CUST2", { name: "Renamed Wallet", description: "ok" }, "U1", db);
  assert.equal(updated.name, "Renamed Wallet");
});

test("G4 account with no voucher references remains editable", async () => {
  const db = world();
  const svc = makeService();
  const updated = await svc.updateChartOfAccount("CUST3", { name: "Spare Vault" }, "U1", db);
  assert.equal(updated.name, "Spare Vault");
});

// ── G5: manual voucher account validation ──────────────────────────────────

const voucherInput = (accountId: string, extra: Record<string, any> = {}) => ({
  voucherType: "JOURNAL" as const,
  entityType: "VENDOR" as const,
  entityId: "V1",
  narration: "test",
  createdBy: "U1",
  entries: [
    { accountId, debitAmount: 100, creditAmount: 0 },
    { accountId: "CUST3", debitAmount: 0, creditAmount: 100 },
  ],
  ...extra,
});

test("G5a manual voucher rejects an inactive account", async () => {
  const db = world();
  db.tables.chartOfAccount.find((a: any) => a.id === "CUST1").isActive = false;
  const svc = makeService();
  await rejects(svc.createVoucher(voucherInput("CUST1"), db), /inactive/i);
});

test("G5b manual voucher rejects an account from another entity", async () => {
  const db = world();
  const svc = makeService();
  await rejects(svc.createVoucher(voucherInput("PLAT1"), db), /does not belong/i);
});

test("G5c manual voucher rejects an unknown account", async () => {
  const db = world();
  const svc = makeService();
  await rejects(svc.createVoucher(voucherInput("NOPE"), db), /Account not found/i);
});

test("G5d manual voucher accepts active same-entity accounts", async () => {
  const db = world();
  const svc = makeService();
  const v = await svc.createVoucher(voucherInput("CUST1"), db);
  assert.ok(v.id);
  assert.equal(db.tables.voucherDraftEntry.length, 2);
});

test("G5e isAuto voucher is exempt from account validation", async () => {
  const db = world();
  db.tables.chartOfAccount.find((a: any) => a.id === "CUST1").isActive = false;
  const svc = makeService();
  const v = await svc.createVoucher(voucherInput("CUST1", { isAuto: true, idempotencyKey: "AUTO:1" }), db);
  assert.ok(v.id);
});

// ── G6: posting guard ───────────────────────────────────────────────────────

function draftWorld(accountIsActive: boolean, reversal = false) {
  return createFakeBillingDb({
    user: [{ id: "U1", role: "ADMIN", vendorId: null }],
    chartOfAccount: [
      { id: "CUST1", code: "1010", name: "Petty Cash", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: false, canDelete: true, isActive: accountIsActive },
      { id: "CUST3", code: "1030", name: "Spare Safe", accountClass: "ASSET", entityType: "VENDOR", entityId: "V1", isSystem: false, canDelete: true, isActive: true },
    ],
    voucher: [
      {
        id: "V1", voucherNumber: "V001", voucherType: "JOURNAL", entityType: "VENDOR", entityId: "V1",
        status: "DRAFT", isLocked: false, isReversed: false, reversalOfId: reversal ? "ORIG" : null,
        voucherDate: NOW, createdAt: NOW, updatedAt: NOW,
      },
    ],
    voucherDraftEntry: [
      { id: "D1", voucherId: "V1", accountId: "CUST1", debitAmount: "100", creditAmount: "0" },
      { id: "D2", voucherId: "V1", accountId: "CUST3", debitAmount: "0", creditAmount: "100" },
    ],
  });
}

test("G6a posting rejects when an account was deactivated after drafting", async () => {
  const db = draftWorld(false);
  const svc = makeService();
  await rejects(svc.postVoucher("V1", "U1", db), /inactive account/i);
  assert.equal(db.tables.voucher.find((v: any) => v.id === "V1").status, "DRAFT", "claim rolled back");
});

test("G6b reversal mirror posts even with an inactive account", async () => {
  const db = draftWorld(false, true);
  const svc = makeService();
  await svc.postVoucher("V1", "U1", db);
  assert.equal(db.tables.voucher.find((v: any) => v.id === "V1").status, "POSTED");
});
