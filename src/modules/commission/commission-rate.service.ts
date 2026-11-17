// Commission rate resolution — single source of truth for every consumer
// (delivery voucher, return voucher, agent commission, admin UI previews).
//
// Canonical unit: PERCENT (0-100, 2dp) in tables/API/UI. The order-accounting
// boundary calls `resolveCommissionRateFraction` (or divides by 100 once) and
// every calculation below that boundary works with a fraction.
//
// Priority (first match wins):
//   VENDOR_CATEGORY -> VENDOR (fixed, else relative adjustment applied to the
//   base) -> BADGE_CATEGORY -> BADGE -> CATEGORY (exact, then nearest ancestor)
//   -> GLOBAL_DEFAULT. A missing global setting throws — never a silent 0%.
import { prisma } from "../../config/prisma.ts";
import { getPlatformSetting } from "../shared/platform-settings.ts";

const db = prisma as any;

export type CommissionSource =
  | "VENDOR_CATEGORY"
  | "VENDOR"
  | "BADGE_CATEGORY"
  | "BADGE"
  | "CATEGORY"
  | "GLOBAL_DEFAULT";

export type ResolvedCommissionPercent = {
  rate: number; // percent, 2dp
  source: CommissionSource;
  badgeId?: string | null;
  adjustment?: { mode: "DELTA_POINTS" | "DELTA_PERCENT"; value: number } | null;
};

export class CommissionConfigError extends Error {
  readonly code = "COMMISSION_CONFIG_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "CommissionConfigError";
  }
}

export const COMMISSION_SCOPES = [
  "GLOBAL_DEFAULT",
  "CATEGORY",
  "VENDOR",
  "VENDOR_CATEGORY",
  "BADGE",
  "BADGE_CATEGORY",
] as const;
export type CommissionScope = (typeof COMMISSION_SCOPES)[number];

export const COMMISSION_SOURCES = ["MANUAL", "EXCEL", "BULK", "AUTO"] as const;
export type CommissionChangeSource = (typeof COMMISSION_SOURCES)[number];

export function roundPercent(value: number): number {
  if (!Number.isFinite(value)) throw new CommissionConfigError("Commission rate must be a finite number");
  // Decimal half-up at 2dp without float drift.
  return Number((Math.round((value + Number.EPSILON) * 100) / 100).toFixed(2));
}

export function assertPercent(value: unknown, label = "Commission rate"): number {
  const n = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(n)) throw new CommissionConfigError(`${label} must be a number`);
  if (n < 0 || n > 100) throw new CommissionConfigError(`${label} must be between 0 and 100`);
  return roundPercent(n);
}

export function clampPercent(value: number): number {
  return roundPercent(Math.min(100, Math.max(0, value)));
}

/** The one percent -> fraction conversion. */
export function percentToFraction(percent: number): number {
  return roundPercent(percent) / 100;
}

export async function getGlobalDefaultRate(): Promise<number> {
  const row = await getPlatformSetting("commission_default_rate");
  if (!row) {
    throw new CommissionConfigError(
      "platform_settings key 'commission_default_rate' is missing — refusing to fall back to 0% (per spec).",
    );
  }
  return assertPercent(row.value, "commission_default_rate");
}

type BadgeContext = { badgeId: string | null; badgeRate: number | null; badgeCategoryRate: number | null };

async function resolveBadgeContext(vendorId: string, categoryId: string | null): Promise<BadgeContext> {
  if (!db.vendorBadgeAssignment || !db.vendorBadge || !db.badgeCommissionRule || !db.badgeCategoryOverride) {
    return { badgeId: null, badgeRate: null, badgeCategoryRate: null };
  }
  const now = new Date();
  const assignment = await db.vendorBadgeAssignment.findFirst({
    where: {
      vendorId,
      OR: [{ validTo: null }, { validTo: { gt: now } }],
      validFrom: { lte: now },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!assignment) return { badgeId: null, badgeRate: null, badgeCategoryRate: null };

  const badge = await db.vendorBadge.findUnique({ where: { id: assignment.badgeId } });
  if (!badge || !badge.isActive) return { badgeId: null, badgeRate: null, badgeCategoryRate: null };

  const rule = await db.badgeCommissionRule.findFirst({
    where: { badgeId: badge.id, isActive: true },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  if (!rule) return { badgeId: badge.id, badgeRate: null, badgeCategoryRate: null };

  let categoryRate: number | null = null;
  if (categoryId) {
    const override = await db.badgeCategoryOverride.findUnique({
      where: { ruleId_categoryId: { ruleId: rule.id, categoryId } },
    });
    if (override) categoryRate = roundPercent(override.rate);
  }
  return { badgeId: badge.id, badgeRate: roundPercent(rule.baseRate), badgeCategoryRate: categoryRate };
}

/** Walks exact category, then nearest ancestor, returning the first CATEGORY rate. */
async function resolveCategoryRate(categoryId: string | null): Promise<number | null> {
  let current = categoryId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const row = await prisma.categoryCommission.findUnique({ where: { categoryId: current } });
    if (row) return roundPercent(row.rate);
    const category = await prisma.category.findUnique({ where: { id: current }, select: { parentId: true } });
    current = category?.parentId ?? null;
  }
  return null;
}

function applyAdjustment(base: number, mode: string, value: number): number {
  if (mode === "DELTA_POINTS") return clampPercent(base + value);
  if (mode === "DELTA_PERCENT") return clampPercent(base + (base * value) / 100);
  return clampPercent(base);
}

/**
 * Resolves the effective rate in PERCENT. Also returns the adjustment that was
 * applied (if any) so the admin UI can explain the number.
 */
export async function resolveVendorCommissionPercent(
  vendorId: string,
  categoryId: string | null,
): Promise<ResolvedCommissionPercent> {
  if (categoryId) {
    const vendorCategory = await prisma.vendorCommission.findUnique({
      where: { vendorId_categoryId: { vendorId, categoryId } },
    });
    if (vendorCategory) return { rate: roundPercent(vendorCategory.rate), source: "VENDOR_CATEGORY", adjustment: null };
  }

  const vendorWide = await prisma.vendorCommission.findFirst({ where: { vendorId, categoryId: null } });
  if (vendorWide) return { rate: roundPercent(vendorWide.rate), source: "VENDOR", adjustment: null };

  const adjustmentRow = db.vendorCommissionAdjustment
    ? await db.vendorCommissionAdjustment.findUnique({ where: { vendorId } })
    : null;
  const badge = await resolveBadgeContext(vendorId, categoryId);
  const categoryRate = await resolveCategoryRate(categoryId);

  let base: number;
  let source: CommissionSource;
  if (badge.badgeCategoryRate !== null) {
    base = badge.badgeCategoryRate;
    source = "BADGE_CATEGORY";
  } else if (badge.badgeRate !== null) {
    base = badge.badgeRate;
    source = "BADGE";
  } else if (categoryRate !== null) {
    base = categoryRate;
    source = "CATEGORY";
  } else {
    base = await getGlobalDefaultRate();
    source = "GLOBAL_DEFAULT";
  }

  if (adjustmentRow) {
    return {
      rate: applyAdjustment(base, adjustmentRow.mode, Number(adjustmentRow.value)),
      source: "VENDOR",
      badgeId: badge.badgeId,
      adjustment: { mode: adjustmentRow.mode, value: Number(adjustmentRow.value) },
    };
  }
  return { rate: base, source, badgeId: badge.badgeId, adjustment: null };
}

/**
 * Vendor-wide bulk variant of `resolveVendorCommissionPercent(vendorId, null)`
 * for admin lists/overview. Same priority, but six queries in total instead of
 * ~seven per vendor — these screens are latency-bound on DB round trips.
 */
export async function resolveVendorCommissionPercentsBulk(
  vendorIds: string[],
  preloadedDefaultRate?: number,
): Promise<{ rates: Map<string, ResolvedCommissionPercent>; globalDefault: number }> {
  const ids = [...new Set(vendorIds)];
  const rates = new Map<string, ResolvedCommissionPercent>();
  if (!ids.length) return { rates, globalDefault: preloadedDefaultRate ?? (await getGlobalDefaultRate()) };

  const hasBadges = Boolean(db.vendorBadgeAssignment && db.vendorBadge && db.badgeCommissionRule);
  const now = new Date();
  const [fixed, adjustments, assignments, badges, rules, globalDefault] = await Promise.all([
    prisma.vendorCommission.findMany({ where: { vendorId: { in: ids }, categoryId: null } }),
    db.vendorCommissionAdjustment ? db.vendorCommissionAdjustment.findMany({ where: { vendorId: { in: ids } } }) : [],
    hasBadges
      ? db.vendorBadgeAssignment.findMany({
          where: { vendorId: { in: ids }, validFrom: { lte: now }, OR: [{ validTo: null }, { validTo: { gt: now } }] },
          orderBy: { createdAt: "desc" },
        })
      : [],
    hasBadges ? db.vendorBadge.findMany() : [],
    hasBadges ? db.badgeCommissionRule.findMany({ where: { isActive: true } }) : [],
    preloadedDefaultRate === undefined ? getGlobalDefaultRate() : preloadedDefaultRate,
  ]);

  const fixedByVendor = new Map<string, any>(fixed.map((row: any) => [row.vendorId, row]));
  const adjustmentByVendor = new Map<string, any>(adjustments.map((row: any) => [row.vendorId, row]));
  const badgeById = new Map<string, any>(badges.map((badge: any) => [badge.id, badge]));
  const latestAssignment = new Map<string, any>();
  for (const assignment of assignments as any[]) {
    if (!latestAssignment.has(assignment.vendorId)) latestAssignment.set(assignment.vendorId, assignment);
  }
  const ruleByBadge = new Map<string, any>();
  for (const rule of [...(rules as any[])].sort(
    (a: any, b: any) =>
      (b.priority ?? 0) - (a.priority ?? 0) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  )) {
    if (!ruleByBadge.has(rule.badgeId)) ruleByBadge.set(rule.badgeId, rule);
  }

  for (const vendorId of ids) {
    const fixedRow = fixedByVendor.get(vendorId);
    if (fixedRow) {
      rates.set(vendorId, { rate: roundPercent(fixedRow.rate), source: "VENDOR", adjustment: null });
      continue;
    }

    const assignment = latestAssignment.get(vendorId);
    const badge = assignment ? badgeById.get(assignment.badgeId) : null;
    const activeBadge = badge?.isActive ? badge : null;
    const rule = activeBadge ? ruleByBadge.get(activeBadge.id) : null;
    const badgeRate = rule ? roundPercent(rule.baseRate) : null;
    const base = badgeRate ?? globalDefault;
    const source: CommissionSource = badgeRate !== null ? "BADGE" : "GLOBAL_DEFAULT";

    const adjustmentRow = adjustmentByVendor.get(vendorId);
    if (adjustmentRow) {
      rates.set(vendorId, {
        rate: applyAdjustment(base, adjustmentRow.mode, Number(adjustmentRow.value)),
        source: "VENDOR",
        badgeId: activeBadge?.id ?? null,
        adjustment: { mode: adjustmentRow.mode, value: Number(adjustmentRow.value) },
      });
    } else {
      rates.set(vendorId, { rate: base, source, badgeId: activeBadge?.id ?? null, adjustment: null });
    }
  }
  return { rates, globalDefault };
}

/** Fraction for accounting consumers. This is the ONLY /100 in the system. */
export async function resolveCommissionRateFraction(vendorId: string, categoryId: string | null) {
  const resolved = await resolveVendorCommissionPercent(vendorId, categoryId);
  return { rate: percentToFraction(resolved.rate), source: resolved.source };
}

/** Order-accounting already works in fractions; returns Decimal for compatibility. */export async function resolveCommissionRateDecimal(vendorId: string, categoryId: string | null) {
  const { Decimal } = await import("@prisma/client/runtime/library");
  const resolved = await resolveVendorCommissionPercent(vendorId, categoryId);
  return { rate: new Decimal(percentToFraction(resolved.rate)), source: resolved.source, percent: resolved.rate };
}

export type RateChangeInput = {
  scope: CommissionScope;
  oldRate: number | null;
  newRate: number | null;
  source: CommissionChangeSource;
  vendorId?: string | null;
  categoryId?: string | null;
  badgeId?: string | null;
  targetId?: string | null;
  batchId?: string | null;
  note?: string | null;
  actorId?: string | null;
};

/** Append-only history + AuditLog. Never updates or deletes a previous row. */
export async function recordRateChange(input: RateChangeInput, tx?: any) {
  const client = tx ?? db;
  if (!client.commissionRateHistory) {
    throw new CommissionConfigError(
      "commission_rate_history is unavailable — run the 20261113100000_commission_module migration and `prisma generate`, then retry.",
    );
  }
  const delta =
    input.oldRate === null || input.newRate === null ? null : roundPercent(input.newRate - input.oldRate);
  const row = await client.commissionRateHistory.create({
    data: {
      scope: input.scope,
      targetId: input.targetId ?? input.categoryId ?? input.vendorId ?? input.badgeId ?? null,
      vendorId: input.vendorId ?? null,
      categoryId: input.categoryId ?? null,
      badgeId: input.badgeId ?? null,
      oldRate: input.oldRate,
      newRate: input.newRate,
      delta,
      source: input.source,
      batchId: input.batchId ?? null,
      note: input.note ?? null,
      actorId: input.actorId ?? null,
    },
  });
  await client.auditLog.create({
    data: {
      action: "COMMISSION_RATE_CHANGE",
      entity: `CommissionRate:${input.scope}`,
      entityId: row.id,
      userId: input.actorId ?? null,
      oldData: input.oldRate === null ? undefined : { rate: input.oldRate },
      newData: {
        rate: input.newRate,
        scope: input.scope,
        categoryId: input.categoryId ?? null,
        vendorId: input.vendorId ?? null,
        badgeId: input.badgeId ?? null,
        source: input.source,
        batchId: input.batchId ?? null,
      },
    },
  });
  return row;
}
