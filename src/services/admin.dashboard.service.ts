// services/admin.dashboard.service.ts
//
// Aggregated admin dashboard summary (spec: docs/superpowers/specs/2026-11-12-admin-dashboard-redesign-design.md).
// Read-only analytics. All figures derive from actual DB records:
//   revenue    = Σ orders.totalAmount where status = DELIVERED (bucketed by createdAt)
//   category   = delivered vendor-order lines → variant → product → category
//   low stock  = warehouse_stock per variant: Σquantity − ΣreservedQty ≤ 5
// Efficiency: ~14 parallel queries total, $queryRaw for joins/buckets (no N+1).

import { prisma } from "../config/prisma.ts";

export type DashboardRange = {
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  preset: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** Resolve ?preset= or ?from=&to= into a concrete range + equal-length previous period. */
export function resolveRange(query: { preset?: string; from?: string; to?: string }): DashboardRange {
  const now = new Date();
  const to = query.to ? new Date(query.to) : now;
  let from: Date;
  let preset = query.preset ?? "30d";

  if (query.from) {
    from = new Date(query.from);
    preset = "custom";
  } else {
    switch (preset) {
      case "today": from = startOfDay(now); break;
      case "7d": from = startOfDay(new Date(now.getTime() - 6 * DAY_MS)); break;
      case "90d": from = startOfDay(new Date(now.getTime() - 89 * DAY_MS)); break;
      case "year": from = new Date(now.getFullYear(), 0, 1); break;
      case "30d":
      default:
        preset = "30d";
        from = startOfDay(new Date(now.getTime() - 29 * DAY_MS));
    }
  }
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || from > to) {
    throw new Error("Invalid date range");
  }
  const span = to.getTime() - from.getTime();
  const previousTo = new Date(from.getTime() - 1);
  const previousFrom = new Date(previousTo.getTime() - span);
  return { from, to, previousFrom, previousTo, preset };
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export async function getDashboardSummary(range: DashboardRange) {
  const { from, to, previousFrom, previousTo } = range;
  const createdIn = { gte: from, lte: to };
  const createdPrev = { gte: previousFrom, lte: previousTo };

  const [
    statusCounts,
    revenueCur,
    revenuePrev,
    ordersCur,
    ordersPrev,
    revenueTrendRows,
    paymentRows,
    categoryRows,
    topVendorGroups,
    topProductRows,
    customersCur,
    customersPrev,
    customerGrowthRows,
    activeVendors,
    totalVendors,
    pendingOrdersCount,
    pendingOrdersList,
    lowStockRows,
    refundGroups,
    fulfillmentRow,
    recentOrders,
    recentPayments,
    newCustomersList,
  ] = await Promise.all([
    // Order status distribution
    prisma.order.groupBy({ by: ["status"], where: { createdAt: createdIn }, _count: { _all: true } }),
    // Revenue (DELIVERED) current + previous
    prisma.order.aggregate({ where: { status: "DELIVERED", createdAt: createdIn }, _sum: { totalAmount: true } }),
    prisma.order.aggregate({ where: { status: "DELIVERED", createdAt: createdPrev }, _sum: { totalAmount: true } }),
    // Orders count current + previous
    prisma.order.count({ where: { createdAt: createdIn } }),
    prisma.order.count({ where: { createdAt: createdPrev } }),
    // Daily revenue + orders trend (delivered revenue; all-status order counts)
    prisma.$queryRaw<Array<{ day: string; revenue: string | number; orders: bigint | number }>>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day,
             COALESCE(SUM("totalAmount") FILTER (WHERE status = 'DELIVERED'), 0) AS revenue,
             COUNT(*)::int AS orders
      FROM "orders"
      WHERE "createdAt" >= ${from} AND "createdAt" <= ${to}
      GROUP BY 1 ORDER BY 1`,
    // Payment method split (order count + delivered amount per method)
    prisma.order.groupBy({
      by: ["paymentmethod"],
      where: { createdAt: createdIn },
      _count: { _all: true },
      _sum: { totalAmount: true },
    }),
    // Sales by category (delivered vendor-order lines)
    prisma.$queryRaw<Array<{ categoryId: string; name: string; revenue: string | number }>>`
      SELECT c.id AS "categoryId", c.name, SUM(oi.price * oi.quantity) AS revenue
      FROM order_items oi
      JOIN vendor_orders vo ON vo.id = oi."vendorOrderId" AND vo.status = 'DELIVERED'
      JOIN product_variants pv ON pv.id = oi."variantId"
      JOIN products p ON p.id = pv."productId" AND p."isDeleted" = false
      JOIN categories c ON c.id = p."categoryId"
      WHERE vo."createdAt" >= ${from} AND vo."createdAt" <= ${to}
      GROUP BY c.id, c.name
      ORDER BY revenue DESC
      LIMIT 6`,
    // Top vendors by delivered subtotal
    prisma.vendorOrder.groupBy({
      by: ["vendorId"],
      where: { status: "DELIVERED", createdAt: createdIn },
      _sum: { subtotal: true },
      _count: { _all: true },
      orderBy: { _sum: { subtotal: "desc" } },
      take: 5,
    }),
    // Top products by units sold (delivered lines)
    prisma.$queryRaw<Array<{ productId: string; name: string; units: bigint | number; revenue: string | number }>>`
      SELECT p.id AS "productId", p.name,
             SUM(oi.quantity)::int AS units,
             SUM(oi.price * oi.quantity) AS revenue
      FROM order_items oi
      JOIN vendor_orders vo ON vo.id = oi."vendorOrderId" AND vo.status = 'DELIVERED'
      JOIN product_variants pv ON pv.id = oi."variantId"
      JOIN products p ON p.id = pv."productId" AND p."isDeleted" = false
      WHERE vo."createdAt" >= ${from} AND vo."createdAt" <= ${to}
      GROUP BY p.id, p.name
      ORDER BY units DESC
      LIMIT 5`,
    // Customer acquisition
    prisma.user.count({ where: { role: "CUSTOMER", createdAt: createdIn } }),
    prisma.user.count({ where: { role: "CUSTOMER", createdAt: createdPrev } }),
    prisma.$queryRaw<Array<{ day: string; count: bigint | number }>>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
      FROM "users"
      WHERE role = 'CUSTOMER' AND "createdAt" >= ${from} AND "createdAt" <= ${to}
      GROUP BY 1 ORDER BY 1`,
    // Active vendors (point-in-time, not ranged)
    prisma.vendor.count({ where: { status: "ACTIVE" } }),
    // Total vendors (for the active-share radial)
    prisma.vendor.count(),
    // Pending orders (point-in-time + latest 5)
    prisma.order.count({ where: { status: "PENDING" } }),
    prisma.order.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, orderNumber: true, totalAmount: true, createdAt: true, user: { select: { name: true, email: true } } },
    }),
    // Low stock: available (quantity - reserved) ≤ 5 per variant
    prisma.$queryRaw<Array<{ variantId: string; productName: string; productId: string; available: bigint | number }>>`
      SELECT ws."variantId", p.id AS "productId", p.name AS "productName",
             (SUM(ws.quantity) - SUM(ws."reservedQty"))::int AS available
      FROM warehouse_stock ws
      JOIN product_variants pv ON pv.id = ws."variantId"
      JOIN products p ON p.id = pv."productId" AND p."isDeleted" = false
      GROUP BY ws."variantId", p.id, p.name
      HAVING (SUM(ws.quantity) - SUM(ws."reservedQty")) <= 5
      ORDER BY available ASC
      LIMIT 10`,
    // Refund stats
    prisma.refund.groupBy({
      by: ["status"],
      where: { createdAt: createdIn },
      _count: { _all: true },
      _sum: { amount: true },
    }),
    // Fulfillment: avg hours confirmed → delivered (vendor consignments delivered in range)
    prisma.$queryRaw<Array<{ avgHours: string | number | null }>>`
      SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (vo."deliveredAt" - o."confirmedAt")) / 3600.0), 0) AS "avgHours"
      FROM vendor_orders vo
      JOIN orders o ON o.id = vo."orderId"
      WHERE vo.status = 'DELIVERED' AND vo."deliveredAt" IS NOT NULL AND o."confirmedAt" IS NOT NULL
        AND vo."createdAt" >= ${from} AND vo."createdAt" <= ${to}`,
    // Recent orders
    prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true, orderNumber: true, totalAmount: true, status: true, paymentmethod: true, createdAt: true,
        user: { select: { name: true, email: true } },
      },
    }),
    // Recent completed payments
    prisma.payment.findMany({
      where: { status: "PAID" },
      orderBy: { paidAt: "desc" },
      take: 5,
      select: { id: true, amount: true, method: true, paidAt: true, order: { select: { orderNumber: true } } },
    }),
    // Newest customers
    prisma.user.findMany({
      where: { role: "CUSTOMER" },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, name: true, email: true, createdAt: true },
    }),
  ]);

  // Vendor names for top-vendor groups (single follow-up query, not N+1)
  const vendorIds = topVendorGroups.map((g) => g.vendorId);
  const vendors = vendorIds.length
    ? await prisma.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, storeName: true } })
    : [];
  const vendorName = new Map(vendors.map((v) => [v.id, v.storeName]));

  const revenue = num(revenueCur._sum.totalAmount);
  const prevRevenue = num(revenuePrev._sum.totalAmount);
  const deliveredCount = statusCounts.find((s) => s.status === "DELIVERED")?._count._all ?? 0;
  const refundTotal = refundGroups.reduce((acc, g) => acc + num(g._sum.amount), 0);
  const refundCount = refundGroups.reduce((acc, g) => acc + g._count._all, 0);
  const terminalCount = statusCounts
    .filter((s) => ["DELIVERED", "CANCELLED", "FAILED_TO_DELIVER", "RETURNED", "REFUNDED"].includes(s.status))
    .reduce((acc, s) => acc + s._count._all, 0);

  return {
    range: {
      preset: range.preset,
      from: from.toISOString(),
      to: to.toISOString(),
      previousFrom: previousFrom.toISOString(),
      previousTo: previousTo.toISOString(),
    },
    stats: {
      revenue,
      orders: ordersCur,
      aov: ordersCur ? Math.round((revenue / Math.max(deliveredCount, 1)) * 100) / 100 : 0,
      newCustomers: customersCur,
      activeVendors,
      totalVendors,
      pendingOrders: pendingOrdersCount,
      lowStockCount: lowStockRows.length,
      refundAmount: Math.round(refundTotal * 100) / 100,
      refundCount,
      refundRate: revenue > 0 ? Math.round((refundTotal / revenue) * 10000) / 100 : 0,
      fulfillment: {
        avgHours: Math.round(num(fulfillmentRow[0]?.avgHours) * 10) / 10,
        deliveredShare: terminalCount ? Math.round((deliveredCount / terminalCount) * 10000) / 100 : 0,
      },
      previous: {
        revenue: prevRevenue,
        orders: ordersPrev,
        newCustomers: customersPrev,
      },
    },
    revenueTrend: revenueTrendRows.map((r) => ({ date: r.day, revenue: num(r.revenue), orders: Number(r.orders) })),
    ordersByStatus: statusCounts.map((s) => ({ status: s.status, count: s._count._all })),
    paymentsByMethod: paymentRows.map((p) => ({
      method: p.paymentmethod,
      count: p._count._all,
      amount: num(p._sum.totalAmount),
    })),
    salesByCategory: categoryRows.map((c) => ({ categoryId: c.categoryId, name: c.name, revenue: num(c.revenue) })),
    topVendors: topVendorGroups.map((g) => ({
      vendorId: g.vendorId,
      storeName: vendorName.get(g.vendorId) ?? "Unknown vendor",
      revenue: num(g._sum.subtotal),
      orders: g._count._all,
    })),
    topProducts: topProductRows.map((p) => ({
      productId: p.productId,
      name: p.name,
      units: Number(p.units),
      revenue: num(p.revenue),
    })),
    customerGrowth: customerGrowthRows.map((r) => ({ date: r.day, count: Number(r.count) })),
    refunds: {
      byStatus: refundGroups.map((g) => ({ status: g.status, count: g._count._all, amount: num(g._sum.amount) })),
    },
    lists: {
      pendingOrders: pendingOrdersList.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        totalAmount: num(o.totalAmount),
        createdAt: o.createdAt,
        customer: o.user?.name ?? o.user?.email ?? "Guest",
      })),
      lowStock: lowStockRows.map((r) => ({
        variantId: r.variantId,
        productId: r.productId,
        productName: r.productName,
        available: Number(r.available),
      })),
      recentOrders: recentOrders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        totalAmount: num(o.totalAmount),
        status: o.status,
        paymentMethod: o.paymentmethod,
        createdAt: o.createdAt,
        customer: o.user?.name ?? o.user?.email ?? "Guest",
      })),
      recentPayments: recentPayments.map((p) => ({
        id: p.id,
        amount: num(p.amount),
        method: p.method,
        paidAt: p.paidAt,
        orderNumber: p.order.orderNumber,
      })),
      newCustomers: newCustomersList.map((u) => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt })),
    },
  };
}
