// tests/commission-record-writer.test.ts
//
// K4 Phase 1 — CommissionRecord delivery-recognition writer.
// DB-free: exercises recordDeliveryCommissionSnapshots with a stubbed tx.
// Run: npx tsx --test tests/commission-record-writer.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { recordDeliveryCommissionSnapshots } from "../src/services/order-accounting.service.ts";

const VARIANTS = [
  { id: "SKU1", productId: "P1", product: { name: "Widget" } },
  { id: "SKU2", productId: "P2", product: { name: "Gadget" } },
];

function makeTx(opts: { variants?: any[] } = {}) {
  const calls: any[] = [];
  return {
    calls,
    productVariant: {
      findMany: async () => opts.variants ?? VARIANTS,
    },
    commissionRecord: {
      createMany: async (a: any) => {
        calls.push(a);
        return { count: a.data.length };
      },
    },
  };
}

function line(over: Record<string, any> = {}) {
  return {
    order_item_id: "OI1",
    sku_id: "SKU1",
    qty: 2,
    unit_price: "100.00",
    line_base: "200.00",
    commission_rate: 10,
    commission_rate_source: "VENDOR_CATEGORY",
    commission_amount: "20.00",
    ...over,
  };
}

test("writes one RECOGNIZED record per line, copying snapshot verbatim", async () => {
  const tx = makeTx();
  await recordDeliveryCommissionSnapshots(tx as any, {
    orderId: "O1", vendorId: "V1", voucherId: "VCH1",
    lineDetails: [line(), line({ order_item_id: "OI2", sku_id: "SKU2", commission_rate_source: "GLOBAL_DEFAULT", commission_rate: 5, commission_amount: "10.00" })],
  });
  assert.equal(tx.calls.length, 1);
  const rows = tx.calls[0].data;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "RECOGNIZED");
  assert.equal(rows[0].eventKey, "crec:VCH1:OI1");
  assert.equal(rows[0].rateSource, "VENDOR_CATEGORY");
  assert.equal(String(rows[0].commissionRate), "10");
  assert.equal(String(rows[0].commissionAmount), "20");
  assert.equal(rows[0].productId, "P1");
  assert.equal(rows[1].rateSource, "GLOBAL_DEFAULT");
  assert.equal(rows[1].eventKey, "crec:VCH1:OI2");
  assert.equal(tx.calls[0].skipDuplicates, true);
});

test("every commission source passes through rateSource unchanged", async () => {
  const sources = ["VENDOR_CATEGORY", "VENDOR", "BADGE", "BADGE_CATEGORY", "CATEGORY", "GLOBAL_DEFAULT"];
  const tx = makeTx();
  await recordDeliveryCommissionSnapshots(tx as any, {
    orderId: "O1", vendorId: "V1", voucherId: "VCH1",
    lineDetails: sources.map((s, i) => line({ order_item_id: `OI${i}`, commission_rate_source: s })),
  });
  const rows = tx.calls[0].data;
  assert.deepEqual(rows.map((r: any) => r.rateSource), sources);
});

test("missing commission evidence is skipped — never fabricated", async () => {
  const tx = makeTx();
  await recordDeliveryCommissionSnapshots(tx as any, {
    orderId: "O1", vendorId: "V1", voucherId: "VCH1",
    lineDetails: [line({ commission_rate: undefined, commission_amount: undefined }), line({ order_item_id: "OI9" })],
  });
  const rows = tx.calls[0].data;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].orderItemId, "OI9");
});

test("missing order_item_id falls back to deterministic line index in eventKey only", async () => {
  const tx = makeTx();
  await recordDeliveryCommissionSnapshots(tx as any, {
    orderId: "O1", vendorId: "V1", voucherId: "VCH1",
    lineDetails: [line({ order_item_id: undefined })],
  });
  const row = tx.calls[0].data[0];
  assert.equal(row.orderItemId, null);
  assert.equal(row.eventKey, "crec:VCH1:line#0");
});

test("duplicate orderItemId within one voucher gets deterministic suffixes", async () => {
  const tx = makeTx();
  await recordDeliveryCommissionSnapshots(tx as any, {
    orderId: "O1", vendorId: "V1", voucherId: "VCH1",
    lineDetails: [line(), line({ sku_id: "SKU2" })],
  });
  const rows = tx.calls[0].data;
  assert.equal(rows[0].eventKey, "crec:VCH1:OI1");
  assert.equal(rows[1].eventKey, "crec:VCH1:OI1#1");
});

test("unknown sku (no product) is skipped with warning — no fabricated product", async () => {
  const tx = makeTx({ variants: [] });
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (m: any) => warns.push(String(m));
  try {
    await recordDeliveryCommissionSnapshots(tx as any, {
      orderId: "O1", vendorId: "V1", voucherId: "VCH1",
      lineDetails: [line()],
    });
  } finally {
    console.warn = orig;
  }
  assert.equal(tx.calls.length, 0, "no createMany when nothing writable");
  assert.equal(warns.length, 1);
});

test("retry safety: same inputs produce identical eventKeys (idempotent upsert)", async () => {
  const tx1 = makeTx(); const tx2 = makeTx();
  const args = { orderId: "O1", vendorId: "V1", voucherId: "VCH1", lineDetails: [line()] };
  await recordDeliveryCommissionSnapshots(tx1 as any, args);
  await recordDeliveryCommissionSnapshots(tx2 as any, args);
  assert.equal(tx1.calls[0].data[0].eventKey, tx2.calls[0].data[0].eventKey);
});
