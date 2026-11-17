// tests/admin-dashboard-summary.test.ts
//
// Admin dashboard summary endpoint (GET /api/admin/dashboard/summary).
// DB-free: Prisma delegates + $queryRaw are stubbed in-memory; auth uses the
// real middleware stack with tokens signed by the test ACCESS_TOKEN_SECRET.
// Run with:
//   npx tsx --test tests/admin-dashboard-summary.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { prisma } from "../src/config/prisma.ts";
import adminDashboardRoutes from "../src/routes/admin.dashboard.routes.ts";
import { authenticateUser } from "../src/middlewares/auth.middleware.ts";
import { resolveRange, getDashboardSummary } from "../src/services/admin.dashboard.service.ts";

// ── resolveRange ─────────────────────────────────────────────────────────────

test("resolveRange: presets produce sane windows with an equal-length previous period", () => {
  for (const preset of ["today", "7d", "30d", "90d", "year"]) {
    const r = resolveRange({ preset });
    assert.equal(r.preset, preset);
    assert.ok(r.from <= r.to, `${preset}: from <= to`);
    assert.equal(r.previousTo.getTime(), r.from.getTime() - 1, `${preset}: previous ends just before from`);
    const span = r.to.getTime() - r.from.getTime();
    const prevSpan = r.previousTo.getTime() - r.previousFrom.getTime();
    assert.equal(prevSpan, span, `${preset}: previous period has the same length`);
  }
});

test("resolveRange: default preset is 30d and custom from/to wins", () => {
  assert.equal(resolveRange({}).preset, "30d");
  const r = resolveRange({ from: "2026-01-01T00:00:00Z", to: "2026-01-31T00:00:00Z" });
  assert.equal(r.preset, "custom");
  assert.equal(r.from.toISOString(), "2026-01-01T00:00:00.000Z");
});

test("resolveRange: rejects invalid and inverted ranges", () => {
  assert.throws(() => resolveRange({ from: "not-a-date" }), /Invalid date range/);
  assert.throws(() => resolveRange({ from: "2026-02-01", to: "2026-01-01" }), /Invalid date range/);
});

// ── getDashboardSummary ───────────────────────────────────────────────────────

type Stub = () => void;

function stubService(): Stub {
  const restores: Stub[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };

  const range = resolveRange({ preset: "30d" });
  const inRange = (d: Date) => d >= range.from && d <= range.to;
  const inPrev = (d: Date) => d >= range.previousFrom && d <= range.previousTo;

  const orders = [
    { id: "O1", orderNumber: "FM-1", totalAmount: 1000, status: "DELIVERED", paymentmethod: "COD", createdAt: mid(range.from, range.to), user: { name: "Asha", email: "a@x.com" } },
    { id: "O2", orderNumber: "FM-2", totalAmount: 500, status: "PENDING", paymentmethod: "BKASH", createdAt: mid(range.from, range.to), user: { name: "Bela", email: "b@x.com" } },
    { id: "O3", orderNumber: "FM-0", totalAmount: 2000, status: "DELIVERED", paymentmethod: "COD", createdAt: mid(range.previousFrom, range.previousTo), user: { name: "Old", email: "o@x.com" } },
  ];
  function mid(a: Date, b: Date) { return new Date((a.getTime() + b.getTime()) / 2); }

  set(prisma.order, "groupBy", async ({ by, where }: any) => {
    const key = by[0];
    const rows = orders.filter((o) => (where.createdAt.gte.getTime() === range.from.getTime() ? inRange(o.createdAt) : inPrev(o.createdAt)));
    const map = new Map<string, { count: number; sum: number }>();
    for (const o of rows) {
      const k = (o as any)[key];
      const cur = map.get(k) ?? { count: 0, sum: 0 };
      cur.count += 1; cur.sum += o.totalAmount;
      map.set(k, cur);
    }
    return [...map.entries()].map(([k, v]) => ({ [key]: k, _count: { _all: v.count }, _sum: { totalAmount: v.sum } }));
  });
  set(prisma.order, "aggregate", async ({ where }: any) => {
    const rows = orders.filter((o) => o.status === where.status && (where.createdAt.gte.getTime() === range.from.getTime() ? inRange(o.createdAt) : inPrev(o.createdAt)));
    return { _sum: { totalAmount: rows.reduce((a, o) => a + o.totalAmount, 0) } };
  });
  set(prisma.order, "count", async ({ where }: any) => {
    if (where.status) return orders.filter((o) => o.status === where.status).length;
    return orders.filter((o) => (where.createdAt.gte.getTime() === range.from.getTime() ? inRange(o.createdAt) : inPrev(o.createdAt))).length;
  });
  set(prisma.order, "findMany", async ({ where }: any) =>
    orders.filter((o) => !where?.status || o.status === where.status).slice(0, 5));
  set(prisma.vendorOrder, "groupBy", async () => [
    { vendorId: "V1", _sum: { subtotal: 900 }, _count: { _all: 1 } },
  ]);
  set(prisma.vendor, "findMany", async () => [{ id: "V1", storeName: "Gadget Hub" }]);
  set(prisma.vendor, "count", async ({ where }: any = {}) => (where?.status === "ACTIVE" ? 7 : 9));
  set(prisma.user, "count", async ({ where }: any) =>
    where.createdAt.gte.getTime() === range.from.getTime() ? 3 : 1);
  set(prisma.user, "findMany", async () => [{ id: "U1", name: "New User", email: "n@x.com", createdAt: new Date() }]);
  set(prisma.payment, "findMany", async () => [
    { id: "P1", amount: 1000, method: "COD", paidAt: new Date(), order: { orderNumber: "FM-1" } },
  ]);
  set(prisma.refund, "groupBy", async () => [
    { status: "APPROVED", _count: { _all: 2 }, _sum: { amount: 150 } },
  ]);
  set(prisma, "$queryRaw", async (strings: TemplateStringsArray) => {
    const sql = strings.join(" ");
    if (sql.includes('FROM "orders"')) return [{ day: "2026-11-10", revenue: "1000", orders: 2 }];
    if (sql.includes("FROM order_items oi") && sql.includes("categories")) return [{ categoryId: "C1", name: "Electronics", revenue: "800" }];
    if (sql.includes("FROM order_items oi")) return [{ productId: "PR1", name: "Phone", units: 4, revenue: "800" }];
    if (sql.includes('FROM "users"')) return [{ day: "2026-11-10", count: 3 }];
    if (sql.includes("FROM warehouse_stock")) return [{ variantId: "V", productId: "PR1", productName: "Phone", available: 2 }];
    if (sql.includes("FROM vendor_orders vo")) return [{ avgHours: "12.5" }];
    throw new Error(`unexpected $queryRaw: ${sql}`);
  });

  return () => restores.reverse().forEach((r) => r());
}

test("getDashboardSummary: aggregates stubbed data into the spec response shape", async () => {
  const restore = stubService();
  try {
    const range = resolveRange({ preset: "30d" });
    const s = await getDashboardSummary(range);

    assert.equal(s.range.preset, "30d");
    // Revenue: only DELIVERED orders in range (1000); previous period 2000.
    assert.equal(s.stats.revenue, 1000);
    assert.equal(s.stats.previous.revenue, 2000);
    assert.equal(s.stats.orders, 2);
    assert.equal(s.stats.previous.orders, 1);
    assert.equal(s.stats.newCustomers, 3);
    assert.equal(s.stats.previous.newCustomers, 1);
    assert.equal(s.stats.activeVendors, 7);
    assert.equal(s.stats.totalVendors, 9);
    assert.equal(s.stats.pendingOrders, 1);
    assert.equal(s.stats.aov, 1000); // 1000 / 1 delivered
    assert.equal(s.stats.refundAmount, 150);
    assert.equal(s.stats.refundCount, 2);
    assert.equal(s.stats.refundRate, 15); // 150 / 1000
    assert.equal(s.stats.fulfillment.avgHours, 12.5);
    assert.equal(s.stats.fulfillment.deliveredShare, 100); // 1 delivered of 1 terminal (PENDING is not terminal)

    assert.deepEqual(s.revenueTrend, [{ date: "2026-11-10", revenue: 1000, orders: 2 }]);
    assert.deepEqual(s.salesByCategory, [{ categoryId: "C1", name: "Electronics", revenue: 800 }]);
    assert.deepEqual(s.topVendors, [{ vendorId: "V1", storeName: "Gadget Hub", revenue: 900, orders: 1 }]);
    assert.deepEqual(s.topProducts, [{ productId: "PR1", name: "Phone", units: 4, revenue: 800 }]);
    assert.deepEqual(s.customerGrowth, [{ date: "2026-11-10", count: 3 }]);
    assert.equal(s.lists.lowStock[0].available, 2);
    assert.equal(s.lists.recentPayments[0].orderNumber, "FM-1");
    assert.equal(s.lists.newCustomers[0].name, "New User");
    assert.equal(s.paymentsByMethod.length, 2);
    assert.ok(s.ordersByStatus.some((o) => o.status === "DELIVERED" && o.count === 1));
  } finally {
    restore();
  }
});

test("getDashboardSummary: empty range returns zeros, not NaN/undefined", async () => {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  const zeroGroups: any[] = [];
  set(prisma.order, "groupBy", async () => zeroGroups);
  set(prisma.order, "aggregate", async () => ({ _sum: { totalAmount: null } }));
  set(prisma.order, "count", async () => 0);
  set(prisma.order, "findMany", async () => []);
  set(prisma.vendorOrder, "groupBy", async () => []);
  set(prisma.vendor, "findMany", async () => []);
  set(prisma.vendor, "count", async () => 0);
  set(prisma.user, "count", async () => 0);
  set(prisma.user, "findMany", async () => []);
  set(prisma.payment, "findMany", async () => []);
  set(prisma.refund, "groupBy", async () => []);
  set(prisma, "$queryRaw", async () => []);
  try {
    const s = await getDashboardSummary(resolveRange({ preset: "7d" }));
    assert.equal(s.stats.revenue, 0);
    assert.equal(s.stats.aov, 0);
    assert.equal(s.stats.refundRate, 0);
    assert.equal(s.stats.fulfillment.avgHours, 0);
    assert.equal(s.stats.fulfillment.deliveredShare, 0);
    assert.deepEqual(s.revenueTrend, []);
    assert.deepEqual(s.topVendors, []);
    assert.deepEqual(s.lists.pendingOrders, []);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

// ── authorization: ADMIN-only through the real middleware ────────────────────

const PEOPLE = {
  ADMIN: { userId: "U_ADMIN", role: "ADMIN" },
  ADMIN_SIDE_EMPLOYEE: { userId: "U_AEMP", role: "EMPLOYEE" },
  VENDOR: { userId: "U_VENDOR", role: "VENDOR" },
  CUSTOMER: { userId: "U_CUST", role: "CUSTOMER" },
} as const;
type Who = keyof typeof PEOPLE | "ANONYMOUS";

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined, ended: false };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => {
    res.body = b;
    res.ended = true;
    res.onEnd?.();
    return res;
  };
  return res;
}

function run(fn: any, req: any, res: any): Promise<"next" | "ended"> {
  return new Promise((resolve, reject) => {
    res.onEnd = () => resolve("ended");
    try {
      const out = fn(req, res, (err?: unknown) => (err ? reject(err) : resolve("next")));
      if (out && typeof out.then === "function") out.catch(reject);
    } catch (e) {
      reject(e);
    }
  });
}

test("router guards: authenticateUser then authorizeRoles(ADMIN) at router level", () => {
  const stack = (adminDashboardRoutes as any).stack as any[];
  assert.equal(stack[0].handle, authenticateUser);
  assert.equal(stack[0].route, undefined);
  assert.equal(stack[1].route, undefined, "role check is router-level");
  const routes = stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.deepEqual(routes, ["get /summary"]);
});

test("access matrix: only ADMIN reaches the controller", async () => {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  const byId = new Map(Object.values(PEOPLE).map((p) => [p.userId, p]));
  set(prisma.user, "findUnique", async ({ where }: any) => {
    const p = byId.get(where.id);
    return p ? { id: p.userId, name: "n", email: null, role: p.role, isActive: true, vendorId: p.role === "VENDOR" ? "V1" : null } : null;
  });
  set(prisma.vendor, "findUnique", async () => null);
  // authenticateUser resolves an Employee row for EMPLOYEE/ADMIN (the latter
  // via getOrCreateAdminEmployee); return one for ADMIN so create is never hit.
  set(prisma.employee, "findFirst", async ({ where }: any) =>
    where.userId === "U_ADMIN" ? { id: "EMP_ADMIN", vendorId: null } : null);
  set(prisma.employee, "create", async () => {
    throw new Error("employee.create must not be called in this test");
  });
  try {
    const routerLayers = ((adminDashboardRoutes as any).stack as any[]).filter((l) => !l.route);
    const expected: Record<Who, string> = {
      ADMIN: "controller",
      ADMIN_SIDE_EMPLOYEE: "403",
      VENDOR: "403",
      CUSTOMER: "403",
      ANONYMOUS: "401",
    };
    const mismatches: string[] = [];
    for (const who of Object.keys(expected) as Who[]) {
      const headers: Record<string, string> = {};
      if (who !== "ANONYMOUS") {
        const p = PEOPLE[who];
        headers.authorization = `Bearer ${jwt.sign({ id: p.userId, role: p.role }, process.env.ACCESS_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "5m" })}`;
      }
      const req: any = { headers, body: {}, query: {}, params: {} };
      const res = fakeRes();
      let outcome = "controller";
      for (const layer of routerLayers) {
        if ((await run(layer.handle, req, res)) === "ended") {
          outcome = String(res.statusCode);
          break;
        }
      }
      if (outcome !== expected[who]) mismatches.push(`${who}: expected ${expected[who]}, got ${outcome}`);
    }
    assert.deepEqual(mismatches, []);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});
