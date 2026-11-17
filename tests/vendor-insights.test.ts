// tests/vendor-insights.test.ts
//
// Vendor directory KPIs + server-side plan / payout-cycle filters.
// DB-free: the service's own Prisma client is stubbed in place.
//   • Dhaka (+06:00) quarter bounds, [from, to) so boundaries never double-count
//   • GMV = Σ VendorOrder.subtotal where DELIVERED and deliveredAt in quarter
//   • platform take = credit − debit on the ADMIN commission-income account
//     (returns/reversals net out; commission VAT is a different account)
//   • coverage metadata distinguishes "৳0" from "no data"
//   • planType / payoutCycle filters, including the explicit "NONE" sentinel
//   npx tsx --test tests/vendor-insights.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { VendorService, resolveDhakaQuarter, vendorServiceDb } from "../src/services/vendor.service.ts";

function stubber() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    const prev = obj[key];
    obj[key] = value;
    restores.push(() => (own ? (obj[key] = prev) : delete obj[key]));
  };
  return { set, restoreAll: () => { while (restores.length) restores.pop()!(); } };
}

/* ─── quarter math ───────────────────────────────────────────────────────── */

test("resolveDhakaQuarter maps a label to Dhaka-local quarter bounds", () => {
  const q4 = resolveDhakaQuarter("2026-Q4");
  assert.equal(q4.key, "2026-Q4");
  // 2026-10-01 00:00 +06:00 === 2026-09-30T18:00Z
  assert.equal(q4.from.toISOString(), "2026-09-30T18:00:00.000Z");
  // 2027-01-01 00:00 +06:00 === 2026-12-31T18:00Z (exclusive)
  assert.equal(q4.to.toISOString(), "2026-12-31T18:00:00.000Z");

  const q1 = resolveDhakaQuarter("2026-Q1");
  assert.equal(q1.from.toISOString(), "2025-12-31T18:00:00.000Z");
  assert.equal(q1.to.toISOString(), "2026-03-31T18:00:00.000Z");
});

test("resolveDhakaQuarter defaults to the current Dhaka quarter", () => {
  // 2026-11-17T20:00Z is already 2026-11-18 02:00 in Dhaka → still Q4.
  assert.equal(resolveDhakaQuarter(undefined, new Date("2026-11-17T20:00:00Z")).key, "2026-Q4");
  // 2026-10-01T01:00Z is 2026-10-01 07:00 in Dhaka → Q4, not Q3.
  assert.equal(resolveDhakaQuarter(undefined, new Date("2026-10-01T01:00:00Z")).key, "2026-Q4");
  assert.equal(resolveDhakaQuarter(undefined, new Date("2026-09-30T17:00:00Z")).key, "2026-Q3");
});

test("resolveDhakaQuarter rejects malformed labels", () => {
  assert.throws(() => resolveDhakaQuarter("2026-Q5"), (e: any) => e?.statusCode === 400);
  assert.throws(() => resolveDhakaQuarter("Q4-2026"), (e: any) => e?.statusCode === 400);
});

/* ─── insights aggregation ───────────────────────────────────────────────── */

test("getQuarterInsights returns delivered GMV, net commission and coverage", async () => {
  const s = stubber();
  const calls: Record<string, any> = {};

  s.set(vendorServiceDb, "vendorOrder", {
    aggregate: async (args: any) => {
      calls.gmv = args;
      return { _sum: { subtotal: "12345.6789" }, _count: { _all: 7 } };
    },
  });
  s.set(vendorServiceDb, "chartOfAccount", {
    findFirst: async (args: any) => {
      calls.account = args;
      return { id: "acct-commission" };
    },
  });
  s.set(vendorServiceDb, "ledgerEntry", {
    aggregate: async (args: any) => {
      calls.ledger = args;
      return {
        _sum: { debitAmount: "50.00", creditAmount: "1080.00" },
        _count: { _all: 5 },
        _min: { entryDate: new Date("2026-10-02T20:45:34.081Z") },
        _max: { entryDate: new Date("2026-10-06T10:52:06.679Z") },
      };
    },
  });

  try {
    const result = await new VendorService().getQuarterInsights("2026-Q4");

    assert.equal(calls.gmv.where.status, "DELIVERED");
    assert.equal(calls.gmv.where.deliveredAt.gte.toISOString(), "2026-09-30T18:00:00.000Z");
    assert.equal(calls.gmv.where.deliveredAt.lt.toISOString(), "2026-12-31T18:00:00.000Z");

    assert.equal(calls.account.where.entityType, "ADMIN");
    assert.equal(calls.account.where.code, "ADM-INC-0001");

    assert.equal(calls.ledger.where.accountId, "acct-commission");
    assert.equal(calls.ledger.where.entryDate.gte.toISOString(), "2026-09-30T18:00:00.000Z");

    assert.equal(result.gmv, 12345.68);
    assert.equal(result.platformTake, 1030);
    assert.equal(result.currency, "BDT");
    assert.deepEqual(result.coverage, {
      deliveredOrders: 7,
      ledgerEntries: 5,
      ledgerFrom: "2026-10-02T20:45:34.081Z",
      ledgerTo: "2026-10-06T10:52:06.679Z",
    });
  } finally {
    s.restoreAll();
  }
});

test("getQuarterInsights reports empty coverage instead of inventing revenue", async () => {
  const s = stubber();
  s.set(vendorServiceDb, "vendorOrder", {
    aggregate: async () => ({ _sum: { subtotal: null }, _count: { _all: 0 } }),
  });
  s.set(vendorServiceDb, "chartOfAccount", { findFirst: async () => null });

  try {
    const result = await new VendorService().getQuarterInsights("2026-Q1");
    assert.equal(result.gmv, 0);
    assert.equal(result.platformTake, 0);
    assert.deepEqual(result.coverage, {
      deliveredOrders: 0,
      ledgerEntries: 0,
      ledgerFrom: null,
      ledgerTo: null,
    });
  } finally {
    s.restoreAll();
  }
});

/* ─── list filters ──────────────────────────────────────────────────────── */

async function runGetVendors(filters: Record<string, unknown>) {
  const s = stubber();
  const calls: Record<string, any> = {};
  s.set(vendorServiceDb, "vendor", {
    findMany: async (args: any) => {
      calls.findMany = args;
      return [];
    },
    count: async (args: any) => {
      calls.count = args;
      return 0;
    },
  });
  try {
    await new VendorService().getVendors(filters as any);
    return calls;
  } finally {
    s.restoreAll();
  }
}

test("planType filter is applied server-side (incl. NONE)", async () => {
  const premium = await runGetVendors({ planType: "PREMIUM" });
  assert.deepEqual(premium.findMany.where.subscription, { planType: "PREMIUM" });
  assert.deepEqual(premium.count.where.subscription, { planType: "PREMIUM" });

  const none = await runGetVendors({ planType: "NONE" });
  assert.deepEqual(none.findMany.where.subscription, { is: null });
});

test("payoutCycle filter is applied server-side (incl. NONE)", async () => {
  const monthly = await runGetVendors({ payoutCycle: "MONTHLY" });
  assert.deepEqual(monthly.findMany.where.payoutRule, { cycle: "MONTHLY" });

  const none = await runGetVendors({ payoutCycle: "NONE" });
  assert.deepEqual(none.findMany.where.payoutRule, { is: null });
});

test("plan and cycle filters combine with search, status and commission range", async () => {
  const calls = await runGetVendors({
    status: "ACTIVE",
    search: "store",
    commissionMin: 10,
    commissionMax: 20,
    planType: "BASIC",
    payoutCycle: "WEEKLY",
  });
  const where = calls.findMany.where;
  assert.equal(where.status, "ACTIVE");
  assert.equal(where.currentCommissionRate.gte, 10);
  assert.equal(where.currentCommissionRate.lte, 20);
  assert.deepEqual(where.subscription, { planType: "BASIC" });
  assert.deepEqual(where.payoutRule, { cycle: "WEEKLY" });
  assert.ok(Array.isArray(where.OR) && where.OR.length > 0);
});

test("omitted filters leave the relation clauses untouched", async () => {
  const calls = await runGetVendors({});
  assert.equal(calls.findMany.where.subscription, undefined);
  assert.equal(calls.findMany.where.payoutRule, undefined);
});
