// tests/agent-commission-record-match.test.ts
//
// K4 Phase 2 — platformCommissionForLine consignment-scoped CommissionRecord
// matching. DB-free: stubbed db. Run: npx tsx --test tests/agent-commission-record-match.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { platformCommissionForLine } from "../src/modules/agent/services/agent-commission.service.ts";

const deps: any = {
  resolvePlatformRate: async () => ({ rate: 0.10, source: "GLOBAL_DEFAULT" }),
};

function rec(id: string, voucherId: string, quantity: number, amount: string, rate = 10) {
  return { id, voucherId, quantity, commissionAmount: amount, commissionRate: rate };
}

function makeDb(opts: {
  vouchers?: any[];
  records?: any[];
  recordHits?: Record<string, any[]>; // voucherId -> records for findFirst probe
}) {
  const vouchers = opts.vouchers ?? [];
  const records = opts.records ?? [];
  const voucherQueries: any[] = [];
  const recordQueries: any[] = [];
  return {
    voucherQueries, recordQueries,
    voucher: { findMany: async (a: any) => { voucherQueries.push(a); return vouchers; } },
    commissionRecord: {
      findFirst: async (a: any) => {
        const list = opts.recordHits?.[a.where.voucherId] ?? records.filter((r) => r.voucherId === a.where.voucherId);
        return list[0] ?? null;
      },
      findMany: async (a: any) => {
        recordQueries.push(a);
        const w = a.where;
        return records.filter((r) =>
          r.orderItemId === undefined || true // records carry implicit orderItemId via fixture
        ).filter((r) => {
          if (w.voucherId && r.voucherId !== w.voucherId) return false;
          if (w.status?.not === "REVERSED" && r.status === "REVERSED") return false;
          return true;
        });
      },
    },
    orderItemDiscount: { findMany: async () => [] },
  } as any;
}

// Attach orderItemId to records for filtering simplicity
function withItem(records: any[], orderItemId = "OI1") {
  return records.map((r) => ({ ...r, orderItemId }));
}

const LINE = { orderItemId: "OI1", vendorId: "V1", categoryId: null, unitPrice: "500", lineQuantity: 10, quantity: 4, deliveryId: "D2" };

test("single delivery: matches the consignment's own record", async () => {
  const db = makeDb({
    vouchers: [{ id: "VCH-A" }],
    records: withItem([rec("R1", "VCH-A", 10, "500")]),
  });
  const out = await platformCommissionForLine(LINE, deps, db);
  assert.equal(out.amount, "200.0000"); // 500 × 4/10
  assert.equal(out.detail.source, "COMMISSION_RECORD");
  assert.equal(out.detail.commissionRecordId, "R1");
  assert.equal(db.recordQueries[0].where.voucherId, "VCH-A");
});

test("two consignments, different rates: picks THIS delivery's record", async () => {
  // D1 shipped 6 @10% (R1: qty6 amt300), D2 ships 4 @12% (R2: qty4 amt240)
  const db = makeDb({
    vouchers: [{ id: "VCH-D2" }],
    records: withItem([rec("R2", "VCH-D2", 4, "240", 12), rec("R1", "VCH-D1", 6, "300", 10)]),
  });
  const out = await platformCommissionForLine(LINE, deps, db);
  assert.equal(out.amount, "240.0000"); // 240 × 4/4 — D2's own record, not D1's
  assert.equal(out.detail.commissionRecordId, "R2");
});

test("partial delivery: scoped quantity pro-rates the right record", async () => {
  const db = makeDb({
    vouchers: [{ id: "VCH-P" }],
    records: withItem([rec("R1", "VCH-P", 6, "300")]),
  });
  const out = await platformCommissionForLine({ ...LINE, quantity: 2 }, deps, db);
  assert.equal(out.amount, "100.0000"); // 300 × 2/6
});

test("retry/idempotency: same inputs → same record and amount", async () => {
  const mk = () => makeDb({ vouchers: [{ id: "VCH-A" }], records: withItem([rec("R1", "VCH-A", 10, "500")]) });
  const a = await platformCommissionForLine(LINE, deps, mk());
  const b = await platformCommissionForLine(LINE, deps, mk());
  assert.equal(a.amount, b.amount);
  assert.equal(a.detail.commissionRecordId, b.detail.commissionRecordId);
});

test("return scenario: REVERSED records are excluded from matching", async () => {
  const db = makeDb({
    vouchers: [{ id: "VCH-A" }],
    records: withItem([
      { ...rec("R1", "VCH-A", 10, "500"), status: "RECOGNIZED" },
      { ...rec("R1R", "VCH-A", 4, "-200"), status: "REVERSED" },
    ]),
  });
  // findFirst probe must skip the REVERSED row → finds R1 (RECOGNIZED)
  const out = await platformCommissionForLine(LINE, deps, db);
  assert.equal(out.detail.commissionRecordId, "R1");
});

test("voucher exists but no CommissionRecord → resolver fallback (legacy)", async () => {
  const db = makeDb({ vouchers: [{ id: "VCH-LEGACY" }], records: [] });
  const out = await platformCommissionForLine(LINE, deps, db);
  assert.equal(out.detail.source, "LINE_RESOLVER");
  assert.equal(out.amount, "200.0000"); // charged 500×4=2000 × 10% live rate
});

test("no delivery voucher at all → resolver fallback", async () => {
  const db = makeDb({ vouchers: [], records: withItem([rec("R1", "VCH-X", 10, "500")]) });
  const out = await platformCommissionForLine(LINE, deps, db);
  assert.equal(out.detail.source, "LINE_RESOLVER");
  // and the unscoped record is NOT used even though it exists
});

test("no deliveryId → legacy unscoped lookup preserved", async () => {
  const db = makeDb({ vouchers: [], records: withItem([rec("R1", "VCH-X", 10, "500")]) });
  const { deliveryId, ...line } = LINE;
  const out = await platformCommissionForLine(line as any, deps, db);
  assert.equal(out.detail.source, "COMMISSION_RECORD");
  assert.equal(db.voucherQueries.length, 0, "no voucher lookup without deliveryId");
});
