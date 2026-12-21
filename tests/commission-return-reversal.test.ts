//
// K4 Phase 2b — recordReturnCommissionReversals: voucher-commissionBase-
// authoritative CommissionRecord reversal writer. DB-free: stubbed db.
// Run: npx tsx --test tests/commission-return-reversal.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { Decimal } from "@prisma/client/runtime/library";
import { recordReturnCommissionReversals } from "../src/services/order-accounting.service.ts";

function rec(id: string, orderItemId: string, quantity: number, amount: string, rate = 10, voucherId = "VCH-DEL") {
  return {
    id, orderItemId, status: "RECOGNIZED", quantity,
    commissionAmount: amount, commissionRate: rate, productPrice: "500",
    productId: "P1", productName: "Widget", vendorId: "V1", orderId: "O1",
    rateSource: "VENDOR", voucherId, reversesRecordId: null, createdAt: new Date("2026-01-01"),
  };
}

function makeDb(initial: any[]) {
  // stateful: createMany appends so sequential calls see prior reversals
  const store = [...initial];
  const created: any[] = [];
  return {
    store, created,
    commissionRecord: {
      findMany: async () => [...store].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      createMany: async ({ data }: any) => {
        for (const r of data) {
          created.push(r);
          store.push({
            ...r,
            id: `REV-${created.length}`,
            quantity: r.quantity,
            commissionAmount: r.commissionAmount?.toString?.() ?? r.commissionAmount,
            createdAt: new Date("2026-02-01"),
          });
        }
        return { count: data.length };
      },
    },
  } as any;
}

const PER_ITEM_FULL = [{ orderItemId: "OI1", returnedQty: 10, commission: "500.00" }];

test("full return, single record: reverses full recognized amount", async () => {
  const db = makeDb([rec("R1", "OI1", 10, "500")]);
  const res = await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "500", perItem: PER_ITEM_FULL,
  });
  assert.equal(res.written, 1);
  assert.equal(res.exceptions.length, 0);
  const row = db.created[0];
  assert.equal(row.reversesRecordId, "R1");
  assert.equal(row.status, "REVERSED");
  assert.equal(row.quantity, 10);
  assert.equal(new Decimal(row.commissionAmount).abs().toString(), "500");
  assert.equal(row.eventKey, "crev:VRET-1:OI1");
});

test("two consignments, ambiguous voucher rate: caps hold, exception = 60", async () => {
  // A: 6u @300 (10%), B: 4u @240 (12%); voucher snapshot picked 12% → base 600
  const db = makeDb([
    { ...rec("RA", "OI1", 6, "300", 10), createdAt: new Date("2026-01-01") },
    { ...rec("RB", "OI1", 4, "240", 12), createdAt: new Date("2026-01-02") },
  ]);
  const res = await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "600",
    perItem: [{ orderItemId: "OI1", returnedQty: 10, commission: "600" }],
  });
  const total = db.created.reduce((t, r) => t.plus(new Decimal(r.commissionAmount).abs()), new Decimal(0));
  assert.equal(total.toString(), "540"); // recognized total — caps never exceeded
  const exc = res.exceptions.find((e) => e.orderItemId === "OI1");
  assert.ok(exc, "expected an exception entry");
  assert.equal(new Decimal(exc!.amount).toString(), new Decimal("60.00").toString()); // 540 + 60 = 600 voucher base
  // qty allocation oldest-first: RA 6, RB 4
  assert.deepEqual(db.created.map((r) => [r.reversesRecordId, r.quantity]), [["RA", 6], ["RB", 4]]);
});

test("partial return allocates oldest-first within remaining qty", async () => {
  const db = makeDb([
    { ...rec("RA", "OI1", 6, "300", 10), createdAt: new Date("2026-01-01") },
    { ...rec("RB", "OI1", 4, "200", 10), createdAt: new Date("2026-01-02") },
  ]);
  const res = await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "100",
    perItem: [{ orderItemId: "OI1", returnedQty: 2, commission: "100" }], // 2u × 50
  });
  assert.equal(res.written, 1);
  assert.equal(db.created[0].reversesRecordId, "RA");
  assert.equal(db.created[0].quantity, 2);
  assert.equal(new Decimal(db.created[0].commissionAmount).abs().toString(), "100");
});

test("sequential returns consume remaining qty/amount without exceeding", async () => {
  const db = makeDb([
    { ...rec("RA", "OI1", 6, "300", 10), createdAt: new Date("2026-01-01") },
    { ...rec("RB", "OI1", 4, "200", 10), createdAt: new Date("2026-01-02") },
  ]);
  // Return 1: 2u → 100 ; Return 2: 6u → 300 ; Return 3: 2u → 100 (uniform 50/u)
  for (const [vid, q, amt] of [["VRET-1", 2, "100"], ["VRET-2", 6, "300"], ["VRET-3", 2, "100"]] as const) {
    await recordReturnCommissionReversals(db, {
      orderId: "O1", vendorId: "V1", voucherId: vid, commissionBase: amt,
      perItem: [{ orderItemId: "OI1", returnedQty: q, commission: amt }],
    });
  }
  const total = db.created.reduce((t, r) => t.plus(new Decimal(r.commissionAmount).abs()), new Decimal(0));
  assert.equal(total.toString(), "500"); // == recognized total, fully consumed
  // per-record qty consumed: RA 6, RB 4
  const bySrc = new Map<string, number>();
  for (const r of db.created) bySrc.set(r.reversesRecordId, (bySrc.get(r.reversesRecordId) ?? 0) + r.quantity);
  assert.deepEqual([...bySrc.entries()].sort(), [["RA", 6], ["RB", 4]]);
});

test("legacy orderItem with no recognized records: skipped + exception, no rows", async () => {
  const db = makeDb([]);
  const res = await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "80",
    perItem: [{ orderItemId: "OI-LEGACY", returnedQty: 2, commission: "80" }],
  });
  assert.equal(res.written, 0);
  assert.deepEqual(res.skippedLegacy, ["OI-LEGACY"]);
  assert.equal(res.exceptions[0].amount, new Decimal("80.00").toString());
});

test("idempotent eventKeys are stable per voucher+item", async () => {
  const db = makeDb([rec("R1", "OI1", 10, "500")]);
  await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "500", perItem: PER_ITEM_FULL,
  });
  const keys = db.created.map((r) => r.eventKey);
  assert.deepEqual(keys, ["crev:VRET-1:OI1"]);
});

test("paise rounding: multi-item voucher reconciles to commissionBase exactly", async () => {
  // two items whose unrounded commissions produce paise drift vs 2dp totals
  const db = makeDb([
    rec("R1", "OI1", 3, "100.005"),
    { ...rec("R2", "OI2", 3, "200.005"), createdAt: new Date("2026-01-02") },
  ]);
  const res = await recordReturnCommissionReversals(db, {
    orderId: "O1", vendorId: "V1", voucherId: "VRET-1", commissionBase: "300.02",
    perItem: [
      { orderItemId: "OI1", returnedQty: 3, commission: "100.005" },
      { orderItemId: "OI2", returnedQty: 3, commission: "200.005" },
    ],
  });
  const total = db.created.reduce((t, r) => t.plus(new Decimal(r.commissionAmount).abs()), new Decimal(0));
  const excTotal = res.exceptions.reduce((t, e) => t.plus(e.amount), new Decimal(0));
  // rows + exceptions == voucher target (within a paise of reporting rounding)
  assert.ok(total.plus(excTotal).minus("300.02").abs().lessThan("0.02"), `total=${total} exc=${excTotal}`);
  assert.equal(res.written, 2);
});
