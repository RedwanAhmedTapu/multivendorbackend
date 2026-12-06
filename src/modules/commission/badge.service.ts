// Badge-wise commission: badge definitions, discount rules (FIXED_POINTS or
// PERCENT off the category/global base, optional per-category override) and
// eligibility-based auto assignment.
//
// Eligibility is computed from live VendorOrder / Review rows — NOT from the
// VendorPerformance cache (audit: the cache is unmaintained).
import { prisma } from "../../config/prisma.ts";
import {
  assertPercent,
  CommissionConfigError,
  normalizeDiscountType,
  recordRateChange,
  roundPercent,
  type BadgeDiscountType,
} from "./commission-rate.service.ts";
import { loadCategoryPaths } from "./commission.service.ts";

const db = prisma as any;

export type BadgeCondition = { metric: "completedOrders" | "sales" | "avgRating"; op: ">=" | "<=" | ">" | "<"; value: number };

export function evaluateConditions(
  conditions: any,
  facts: { completedOrders: number; sales: number; avgRating: number },
): boolean {
  if (!conditions || typeof conditions !== "object") return true;
  const check = (c: BadgeCondition) => {
    const actual = facts[c.metric];
    if (typeof actual !== "number" || !Number.isFinite(actual)) return false;
    switch (c.op) {
      case ">=":
        return actual >= c.value;
      case "<=":
        return actual <= c.value;
      case ">":
        return actual > c.value;
      case "<":
        return actual < c.value;
      default:
        return false;
    }
  };
  const all = Array.isArray(conditions.all) ? conditions.all : [];
  const any = Array.isArray(conditions.any) ? conditions.any : [];
  if (all.length && !all.every(check)) return false;
  if (any.length && !any.some(check)) return false;
  return true;
}

export async function vendorEligibilityFacts(vendorId: string) {
  const [orders, sales, review] = await Promise.all([
    prisma.vendorOrder.count({ where: { vendorId, status: "DELIVERED" } }),
    prisma.vendorOrder.aggregate({ where: { vendorId, status: "DELIVERED" }, _sum: { subtotal: true } }),
    prisma.review.aggregate({
      where: { status: "PUBLISHED", product: { vendorId } },
      _avg: { rating: true },
      _count: { _all: true },
    }),
  ]);
  return {
    completedOrders: orders,
    sales: Number(sales._sum?.subtotal ?? 0),
    avgRating: Number(review._avg.rating ?? 0),
    reviewCount: review._count._all,
  };
}

async function badgeWithRule(badgeId: string) {
  const badge = await db.vendorBadge.findUnique({ where: { id: badgeId } });
  if (!badge) throw new CommissionConfigError("Badge not found");
  const rule = await db.badgeCommissionRule.findFirst({
    where: { badgeId },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  const overrides = rule
    ? await db.badgeCategoryOverride.findMany({ where: { ruleId: rule.id } })
    : [];
  return { badge, rule, overrides };
}

export async function listBadges() {
  const ctx = await loadCategoryPaths();
  const [badges, rules, overrides, assignments] = await Promise.all([
    db.vendorBadge.findMany({ orderBy: [{ priority: "desc" }, { name: "asc" }] }),
    db.badgeCommissionRule.findMany(),
    db.badgeCategoryOverride.findMany(),
    db.vendorBadgeAssignment.groupBy({ by: ["badgeId"], _count: { _all: true } }),
  ]);
  const countMap = new Map(assignments.map((a: any) => [a.badgeId, a._count._all]));
  return badges.map((badge: any) => {
    const rule = rules
      .filter((r: any) => r.badgeId === badge.id)
      .sort((a: any, b: any) => b.priority - a.priority || +a.createdAt - +b.createdAt)[0];
    return {
      id: badge.id,
      name: badge.name,
      priority: badge.priority,
      isActive: badge.isActive,
      vendorCount: countMap.get(badge.id) ?? 0,
      rule: rule
        ? {
            id: rule.id,
            mode: rule.mode,
            discountType: normalizeDiscountType(rule.discountType),
            discountValue: roundPercent(rule.discountValue ?? 0),
            priority: rule.priority,
            conditions: rule.conditions,
            isActive: rule.isActive,
            lastRecalculatedAt: rule.lastRecalculatedAt ?? null,
            overrides: overrides
              .filter((o: any) => o.ruleId === rule.id)
              .map((o: any) => ({
                id: o.id,
                categoryId: o.categoryId,
                categoryPath: ctx.byId.has(o.categoryId) ? ctx.pathOf(ctx.byId.get(o.categoryId)!) : o.categoryId,
                discountType: normalizeDiscountType(o.discountType),
                discountValue: roundPercent(o.discountValue ?? 0),
              })),
          }
        : null,
    };
  });
}

export async function createBadge(input: { name: string; priority?: number; isActive?: boolean }, actorId?: string | null) {
  const name = String(input.name ?? "").trim();
  if (!name) throw new CommissionConfigError("Badge name is required");
  const badge = await db.vendorBadge.create({
    data: { name, priority: Number(input.priority) || 0, isActive: input.isActive ?? true },
  });
  await prisma.auditLog.create({
    data: {
      action: "BADGE_CREATE",
      entity: "VendorBadge",
      entityId: badge.id,
      userId: actorId ?? null,
      newData: { name, priority: badge.priority },
    },
  });
  return badge;
}

export async function updateBadge(
  badgeId: string,
  input: { name?: string; priority?: number; isActive?: boolean },
  actorId?: string | null,
) {
  const existing = await db.vendorBadge.findUnique({ where: { id: badgeId } });
  if (!existing) throw new CommissionConfigError("Badge not found");
  const badge = await db.vendorBadge.update({
    where: { id: badgeId },
    data: {
      ...(typeof input.name === "string" && input.name.trim() ? { name: input.name.trim() } : {}),
      ...(Number.isFinite(Number(input.priority)) ? { priority: Number(input.priority) } : {}),
      ...(typeof input.isActive === "boolean" ? { isActive: input.isActive } : {}),
    },
  });
  await prisma.auditLog.create({
    data: {
      action: "BADGE_UPDATE",
      entity: "VendorBadge",
      entityId: badgeId,
      userId: actorId ?? null,
      oldData: { name: existing.name, priority: existing.priority, isActive: existing.isActive },
      newData: { name: badge.name, priority: badge.priority, isActive: badge.isActive },
    },
  });
  return badge;
}

function normalizeDiscount(input: { discountType?: unknown; discountValue?: unknown }) {
  const discountType: BadgeDiscountType = normalizeDiscountType(input.discountType);
  const discountValue = assertPercent(input.discountValue, "Badge discount");
  return { discountType, discountValue };
}

export async function setBadgeRule(
  badgeId: string,
  input: {
    discountType?: unknown;
    discountValue: unknown;
    mode?: "AUTOMATIC" | "MANUAL";
    priority?: number;
    conditions?: any;
    isActive?: boolean;
  },
  actorId?: string | null,
) {
  await badgeWithRule(badgeId);
  const { discountType, discountValue } = normalizeDiscount(input);
  const existing = await db.badgeCommissionRule.findFirst({
    where: { badgeId },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  const data = {
    mode: input.mode === "AUTOMATIC" ? "AUTOMATIC" : "MANUAL",
    discountType,
    discountValue,
    priority: Number(input.priority) || 0,
    conditions: input.conditions ?? undefined,
    isActive: input.isActive ?? true,
  };
  const rule = existing
    ? await db.badgeCommissionRule.update({ where: { id: existing.id }, data })
    : await db.badgeCommissionRule.create({ data: { badgeId, baseRate: 0, ...data } });
  const oldValue = existing ? roundPercent(existing.discountValue ?? 0) : null;
  if (!existing || oldValue !== discountValue || normalizeDiscountType(existing.discountType) !== discountType) {
    await recordRateChange({
      scope: "BADGE",
      badgeId,
      oldRate: oldValue,
      newRate: discountValue,
      source: "MANUAL",
      note: `${discountType} discount`,
      actorId,
    });
  }
  return rule;
}

export async function setBadgeCategoryOverride(
  badgeId: string,
  categoryId: string,
  input: { discountType?: unknown; discountValue?: unknown },
  actorId?: string | null,
) {
  const { rule } = await badgeWithRule(badgeId);
  if (!rule) throw new CommissionConfigError("Create the badge rule before adding category overrides");
  const ctx = await loadCategoryPaths();
  if (!ctx.byId.has(categoryId)) throw new CommissionConfigError("Category not found");
  const { discountType, discountValue } = normalizeDiscount(input);
  const existing = await db.badgeCategoryOverride.findUnique({
    where: { ruleId_categoryId: { ruleId: rule.id, categoryId } },
  });
  if (
    existing &&
    roundPercent(existing.discountValue ?? 0) === discountValue &&
    normalizeDiscountType(existing.discountType) === discountType
  ) {
    return existing;
  }
  const row = await db.badgeCategoryOverride.upsert({
    where: { ruleId_categoryId: { ruleId: rule.id, categoryId } },
    create: { ruleId: rule.id, categoryId, rate: 0, discountType, discountValue },
    update: { discountType, discountValue },
  });
  await recordRateChange({
    scope: "BADGE_CATEGORY",
    badgeId,
    categoryId,
    oldRate: existing ? roundPercent(existing.discountValue ?? 0) : null,
    newRate: discountValue,
    source: "MANUAL",
    note: `${discountType} discount`,
    actorId,
  });
  return row;
}

export async function removeBadgeCategoryOverride(badgeId: string, categoryId: string, actorId?: string | null) {
  const { rule } = await badgeWithRule(badgeId);
  if (!rule) return { removed: false };
  const existing = await db.badgeCategoryOverride.findUnique({
    where: { ruleId_categoryId: { ruleId: rule.id, categoryId } },
  });
  if (!existing) return { removed: false };
  await db.badgeCategoryOverride.delete({ where: { id: existing.id } });
  await recordRateChange({
    scope: "BADGE_CATEGORY",
    badgeId,
    categoryId,
    oldRate: roundPercent(existing.discountValue ?? 0),
    newRate: null,
    source: "MANUAL",
    note: "Reset to badge default discount",
    actorId,
  });
  return { removed: true };
}

export async function assignBadge(
  badgeId: string,
  vendorIds: string[],
  mode: "MANUAL" | "AUTO" = "MANUAL",
  actorId?: string | null,
  validTo?: Date | null,
) {
  const badge = await db.vendorBadge.findUnique({ where: { id: badgeId } });
  if (!badge) throw new CommissionConfigError("Badge not found");
  const expiry = validTo ?? null;
  let assigned = 0;
  for (const vendorId of vendorIds ?? []) {
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) continue;
    await db.vendorBadgeAssignment.upsert({
      where: { vendorId },
      create: { vendorId, badgeId, mode, validTo: expiry },
      update: { badgeId, mode, validFrom: new Date(), validTo: expiry },
    });
    assigned += 1;
  }
  await prisma.auditLog.create({
    data: {
      action: "BADGE_ASSIGN",
      entity: "VendorBadge",
      entityId: badgeId,
      userId: actorId ?? null,
      newData: { vendorIds, mode, assigned, validTo: expiry },
    },
  });
  return { assigned };
}

export async function setBadgeAssignmentExpiry(
  badgeId: string,
  vendorId: string,
  validTo: string | Date | null,
  actorId?: string | null,
) {
  const existing = await db.vendorBadgeAssignment.findUnique({ where: { vendorId } });
  if (!existing || existing.badgeId !== badgeId) {
    throw new CommissionConfigError("Badge assignment not found for this vendor");
  }
  let expiry: Date | null = null;
  if (validTo) {
    const parsed = validTo instanceof Date ? validTo : new Date(validTo);
    if (Number.isNaN(parsed.getTime())) throw new CommissionConfigError("Invalid expiry date");
    expiry = parsed;
  }
  const row = await db.vendorBadgeAssignment.update({ where: { id: existing.id }, data: { validTo: expiry } });
  await prisma.auditLog.create({
    data: {
      action: "BADGE_ASSIGNMENT_EXPIRY",
      entity: "VendorBadge",
      entityId: badgeId,
      userId: actorId ?? null,
      oldData: { validTo: existing.validTo ?? null },
      newData: { vendorId, validTo: expiry },
    },
  });
  return row;
}

export async function unassignBadge(vendorId: string, actorId?: string | null) {
  const existing = await db.vendorBadgeAssignment.findUnique({ where: { vendorId } });
  if (!existing) return { removed: false };
  await db.vendorBadgeAssignment.delete({ where: { vendorId } });
  await prisma.auditLog.create({
    data: {
      action: "BADGE_UNASSIGN",
      entity: "VendorBadge",
      entityId: existing.badgeId,
      userId: actorId ?? null,
      oldData: { vendorId },
    },
  });
  return { removed: true };
}

/** Re-evaluates eligibility for one badge and syncs AUTO assignments. */
export async function recalculateBadge(badgeId: string, actorId?: string | null) {
  const { rule } = await badgeWithRule(badgeId);
  if (!rule) throw new CommissionConfigError("Badge has no rule");
  if (rule.mode !== "AUTOMATIC") {
    throw new CommissionConfigError("Only AUTOMATIC badge rules can recalculate assignments");
  }
  const vendors = await prisma.vendor.findMany({ select: { id: true } });
  const eligible: string[] = [];
  for (const vendor of vendors) {
    const facts = await vendorEligibilityFacts(vendor.id);
    if (evaluateConditions(rule.conditions, facts)) eligible.push(vendor.id);
  }
  const current = await db.vendorBadgeAssignment.findMany({ where: { badgeId, mode: "AUTO" } });
  const currentIds = new Set(current.map((a: any) => a.vendorId));

  for (const vendorId of eligible) {
    await db.vendorBadgeAssignment.upsert({
      where: { vendorId },
      create: { vendorId, badgeId, mode: "AUTO" },
      update: { badgeId, mode: "AUTO", validFrom: new Date(), validTo: null },
    });
  }
  const toRemove = current.filter((a: any) => !eligible.includes(a.vendorId));
  for (const assignment of toRemove) {
    await db.vendorBadgeAssignment.delete({ where: { id: assignment.id } });
  }
  const recalculatedAt = new Date();
  await db.badgeCommissionRule.update({ where: { id: rule.id }, data: { lastRecalculatedAt: recalculatedAt } });
  await prisma.auditLog.create({
    data: {
      action: "BADGE_RECALCULATE",
      entity: "VendorBadge",
      entityId: badgeId,
      userId: actorId ?? null,
      newData: { eligible: eligible.length, added: eligible.filter((id) => !currentIds.has(id)).length, removed: toRemove.length },
    },
  });
  return {
    eligible: eligible.length,
    added: eligible.filter((id) => !currentIds.has(id)).length,
    removed: toRemove.length,
    lastRecalculatedAt: recalculatedAt,
  };
}

/**
 * Re-runs every active AUTOMATIC badge rule (daily scheduled job). Manual
 * badges are never touched. Idempotent: a repeated tick changes nothing.
 */
export async function recalculateAutomaticBadges(actorId?: string | null) {
  const rules = await db.badgeCommissionRule.findMany({ where: { isActive: true, mode: "AUTOMATIC" } });
  const badgeIds = [...new Set((rules as any[]).map((rule) => rule.badgeId))];
  const results: { badgeId: string; eligible: number; added: number; removed: number }[] = [];
  for (const badgeId of badgeIds) {
    // Re-read the winning rule for the badge (highest priority).
    const { rule } = await badgeWithRule(String(badgeId));
    if (!rule || !rule.isActive || rule.mode !== "AUTOMATIC") continue;
    const result = await recalculateBadge(String(badgeId), actorId);
    results.push({ badgeId: String(badgeId), eligible: result.eligible, added: result.added, removed: result.removed });
  }
  return results;
}

export async function badgeEligibilityPreview(
  badgeId: string,
  query: { page?: number; limit?: number; search?: string } = {},
) {
  const { rule } = await badgeWithRule(badgeId);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 25));
  const search = (typeof query.search === "string" ? query.search : "").trim().toLowerCase();
  // Facts are computed for every vendor so the "qualify now" count covers the
  // whole set; search narrows the returned rows only.
  const [vendors, assignments] = await Promise.all([
    prisma.vendor.findMany({ select: { id: true, storeName: true, email: true }, orderBy: { storeName: "asc" } }),
    db.vendorBadgeAssignment.findMany({ where: { badgeId } }),
  ]);
  const assignmentByVendor = new Map<string, any>(assignments.map((a: any) => [a.vendorId, a]));
  const emailByVendor = new Map<string, string>(vendors.map((v: any) => [v.id, String(v.email ?? "")]));
  const rows = [];
  for (const vendor of vendors) {
    const facts = await vendorEligibilityFacts(vendor.id);
    const assignment = assignmentByVendor.get(vendor.id);
    rows.push({
      vendorId: vendor.id,
      storeName: vendor.storeName,
      ...facts,
      eligible: rule ? evaluateConditions(rule.conditions, facts) : false,
      assigned: Boolean(assignment),
      assignmentMode: assignment?.mode ?? null,
      validTo: assignment?.validTo ?? null,
    });
  }
  const eligibleCount = rows.filter((row) => row.eligible).length;
  const matched = search
    ? rows.filter(
        (row) =>
          row.storeName.toLowerCase().includes(search) ||
          row.vendorId.toLowerCase().includes(search) ||
          (emailByVendor.get(row.vendorId) ?? "").toLowerCase().includes(search),
      )
    : rows;
  const total = matched.length;
  return {
    rule: rule
      ? {
          discountType: normalizeDiscountType(rule.discountType),
          discountValue: roundPercent(rule.discountValue ?? 0),
          conditions: rule.conditions,
          mode: rule.mode,
          lastRecalculatedAt: rule.lastRecalculatedAt ?? null,
        }
      : null,
    assignedCount: assignmentByVendor.size,
    eligibleCount,
    total,
    page,
    limit,
    pages: Math.ceil(total / limit) || 0,
    truncated: false,
    rows: matched.slice((page - 1) * limit, (page - 1) * limit + limit),
  };
}
