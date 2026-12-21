// tests/admin-order-analytics.test.ts
//
// AdminOrderService.getAnalytics — the /admin-orders/analytics endpoint
// contract. The frontend (multivendorsite adminOrderApi.ts AnalyticsDataPoint)
// expects { date, revenue, orders }[]; the service previously returned
// { label, ... } which the chart could not consume.
//
// DB-free: prisma delegates are stubbed. Run with:
//   npx tsx --test tests/admin-order-analytics.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../src/config/prisma.ts";
import { AdminOrderService } from "../src/services/admin.order.service.ts";

function stubAggregate(sum: any, count: number) {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  set(prisma.vendorOrder as any, "aggregate", async () => ({ _sum: { subtotal: sum } }));
  set(prisma.order as any, "count", async () => count);
  return () => restores.forEach((r) => r());
}

test("daily returns 30 points with the frontend {date,revenue,orders} shape", async () => {
  const restore = stubAggregate("1500.50", 3);
  try {
    const data = await AdminOrderService.getAnalytics("daily");
    assert.equal(data.length, 30);
    for (const p of data) {
      assert.ok(typeof p.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.date), `bad date: ${JSON.stringify(p)}`);
      assert.equal(p.revenue, 1500.5);
      assert.equal(p.orders, 3);
      assert.ok(!("label" in p), "legacy `label` field must not leak into the contract");
    }
    // ascending chronological order, last point is today
    assert.equal(data[29].date, new Date().toISOString().slice(0, 10));
  } finally {
    restore();
  }
});

test("weekly returns 12 points; monthly returns 12 points", async () => {
  const restore = stubAggregate("0", 0);
  try {
    assert.equal((await AdminOrderService.getAnalytics("weekly")).length, 12);
    assert.equal((await AdminOrderService.getAnalytics("monthly")).length, 12);
  } finally {
    restore();
  }
});

test("empty dataset yields zero revenue/orders, never null or NaN", async () => {
  const restore = stubAggregate(null, 0);
  try {
    const data = await AdminOrderService.getAnalytics("monthly");
    assert.equal(data.length, 12);
    for (const p of data) {
      assert.equal(p.revenue, 0);
      assert.equal(p.orders, 0);
    }
  } finally {
    restore();
  }
});

test("vendorId is forwarded into both aggregate and count filters", async () => {
  const seen: any[] = [];
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  set(prisma.vendorOrder as any, "aggregate", async ({ where }: any) => {
    seen.push(where);
    return { _sum: { subtotal: null } };
  });
  set(prisma.order as any, "count", async ({ where }: any) => {
    seen.push(where);
    return 0;
  });
  try {
    await AdminOrderService.getAnalytics("daily", "V1");
    assert.ok(seen.length >= 2);
    const voWhere = seen.find((w) => w.status === "DELIVERED");
    const orderWhere = seen.find((w) => w.createdAt);
    assert.equal(voWhere.vendorId, "V1");
    assert.deepEqual(orderWhere.vendorOrders, { some: { vendorId: "V1" } });
  } finally {
    restores.forEach((r) => r());
  }
});
