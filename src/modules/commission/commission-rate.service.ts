// Commission rate resolution — single source of truth for every consumer
// (delivery voucher, return voucher, agent commission, admin UI previews).
//
// Canonical unit: PERCENT (0-100, 2dp) in tables/API/UI. The order-accounting
// boundary calls `resolveCommissionRateFraction` (or divides by 100 once) and
// every calculation below that boundary works with a fraction.
//
// Priority (first match wins):
//   VENDOR_CATEGORY -> VENDOR-wide fixed -> vendor-wide relative adjustment ->
//   badge discount -> CATEGORY (exact, then nearest ancestor) -> GLOBAL_DEFAULT.
//
// A badge never replaces the rate: it subtracts a discount from the
// category/global base (final = max(0, base - discount)). Discounts are
// FIXED_POINTS (percentage points) or PERCENT (% of the base). A missing global
// setting throws — never a silent 0%.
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

export type BadgeDiscountType = "FIXED_POINTS" | "PERCENT";
export type BadgeDiscountScope = "BADGE" | "BADGE_CATEGORY";

export type AppliedBadgeDiscount = {
  type: BadgeDiscountType;
  /** Configured value: percentage points (FIXED_POINTS) or percent (PERCENT). */
  value: number;
  /** Percentage points actually subtracted from the base. */
  points: number;
  scope: BadgeDiscountScope;
};

/** The full resolution chain, populated by `resolveCommissionBreakdown`. */
export type CommissionBreakdown = {
  categoryRate: number | null;
  baseRate: number;
  baseSource: "CATEGORY" | "GLOBAL_DEFAULT";
  badgeDiscount: AppliedBadgeDiscount | null;
  afterBadge: number;
  vendorOverride: { kind: "VENDOR_CATEGORY" | "VENDOR"; rate: number } | null;
  adjustment: { mode: "DELTA_POINTS" | "DELTA_PERCENT"; value: number } | null;
};

export type ResolvedCommissionPercent = {
  rate: number; // percent, 2dp
  source: CommissionSource;
  badgeId?: string | null;
  adjustment?: { mode: "DELTA_POINTS" | "DELTA_PERCENT"; value: number } | null;
  /** Present when resolved through the full chain (admin rate checker/detail). */
  breakdown?: CommissionBreakdown;
};

export type BadgeDiscountInput = {
  id: string;
  discountType: unknown;
  discountValue: unknown;
  scope: BadgeDiscountScope;
};

export type ResolutionInputs = {
  vendorCategoryRate: number | null;
  vendorWideRate: number | null;
  adjustment: { mode: string; value: number | string } | null;
  /** Category rate after exact/ancestor lookup (null when no category matched). */
  categoryRate: number | null;
  globalDefault: number;
  badge: BadgeDiscountInput | null;
};

export class CommissionConfigError extends Error {
  readonly code = "COMMISSION_CONFIG_ERROR";
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "CommissionConfigError";
    this.status = status;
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

type BadgeContext = { badgeId: string | null; discount: BadgeDiscountInput | null };

export function normalizeDiscountType(value: unknown): BadgeDiscountType {
  return value === "PERCENT" ? "PERCENT" : "FIXED_POINTS";
}

/** Percentage points a discount removes from `base` (always >= 0). */
export function badgeDiscountPoints(base: number, type: BadgeDiscountType, value: number): number {
  const percent = clampPercent(value);
  return type === "PERCENT" ? roundPercent((base * percent) / 100) : roundPercent(percent);
}

async function resolveBadgeContext(vendorId: string, categoryId: string | null): Promise<BadgeContext> {
  if (!db.vendorBadgeAssignment || !db.vendorBadge || !db.badgeCommissionRule || !db.badgeCategoryOverride) {
    return { badgeId: null, discount: null };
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
  if (!assignment) return { badgeId: null, discount: null };

  const badge = await db.vendorBadge.findUnique({ where: { id: assignment.badgeId } });
  if (!badge || !badge.isActive) return { badgeId: null, discount: null };

  const rule = await db.badgeCommissionRule.findFirst({
    where: { badgeId: badge.id, isActive: true },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  if (!rule) return { badgeId: badge.id, discount: null };

  let discount: BadgeDiscountInput = {
    id: badge.id,
    discountType: rule.discountType,
    discountValue: rule.discountValue,
    scope: "BADGE",
  };
  if (categoryId) {
    const override = await db.badgeCategoryOverride.findUnique({
      where: { ruleId_categoryId: { ruleId: rule.id, categoryId } },
    });
    if (override) {
      discount = {
        id: badge.id,
        discountType: override.discountType,
        discountValue: override.discountValue,
        scope: "BADGE_CATEGORY",
      };
    }
  }
  return { badgeId: badge.id, discount };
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
 * Pure resolution core shared by the per-line resolver and the bulk variant.
 * Vendor overrides win; otherwise the badge discount is subtracted from the
 * category (exact/ancestor) or global default base, then the vendor-wide
 * relative adjustment is applied on top.
 */
export function computeCommissionResolution(input: ResolutionInputs): ResolvedCommissionPercent {
  const categoryRate = input.categoryRate === null ? null : roundPercent(input.categoryRate);
  const baseRate = categoryRate ?? roundPercent(input.globalDefault);
  const baseSource: "CATEGORY" | "GLOBAL_DEFAULT" = categoryRate === null ? "GLOBAL_DEFAULT" : "CATEGORY";

  let badgeDiscount: AppliedBadgeDiscount | null = null;
  if (input.badge) {
    const type = normalizeDiscountType(input.badge.discountType);
    const value = clampPercent(Number(input.badge.discountValue) || 0);
    if (value > 0) {
      badgeDiscount = { type, value, points: badgeDiscountPoints(baseRate, type, value), scope: input.badge.scope };
    }
  }
  const afterBadge = badgeDiscount ? roundPercent(Math.max(0, baseRate - badgeDiscount.points)) : baseRate;

  const breakdown: CommissionBreakdown = {
    categoryRate,
    baseRate,
    baseSource,
    badgeDiscount,
    afterBadge,
    vendorOverride: null,
    adjustment: null,
  };

  if (input.vendorCategoryRate !== null) {
    const rate = roundPercent(input.vendorCategoryRate);
    breakdown.vendorOverride = { kind: "VENDOR_CATEGORY", rate };
    return { rate, source: "VENDOR_CATEGORY", badgeId: input.badge?.id ?? null, adjustment: null, breakdown };
  }
  if (input.vendorWideRate !== null) {
    const rate = roundPercent(input.vendorWideRate);
    breakdown.vendorOverride = { kind: "VENDOR", rate };
    return { rate, source: "VENDOR", badgeId: input.badge?.id ?? null, adjustment: null, breakdown };
  }
  if (input.adjustment) {
    const adjustment = {
      mode: (input.adjustment.mode === "DELTA_PERCENT" ? "DELTA_PERCENT" : "DELTA_POINTS") as "DELTA_POINTS" | "DELTA_PERCENT",
      value: Number(input.adjustment.value),
    };
    breakdown.adjustment = adjustment;
    return {
      rate: applyAdjustment(afterBadge, adjustment.mode, adjustment.value),
      source: "VENDOR",
      badgeId: input.badge?.id ?? null,
      adjustment,
      breakdown,
    };
  }
  const source: CommissionSource = badgeDiscount
    ? badgeDiscount.scope === "BADGE_CATEGORY"
      ? "BADGE_CATEGORY"
      : "BADGE"
    : baseSource;
  return { rate: afterBadge, source, badgeId: input.badge?.id ?? null, adjustment: null, breakdown };
}

// ── Additive chain view (admin Rate Checker) ────────────────────────────────
// Everything below is derived from `computeCommissionResolution`, so the
// winning rate can never diverge from the per-line/bulk resolvers. It only
// adds the losing steps, the standard (category/global) rate and the applied
// adjustment for display.

export type CommissionChainKind = "VENDOR_CATEGORY" | "VENDOR" | "BADGE" | "BASE";
export type CommissionChainState = "WON" | "BEATEN" | "INPUT";

export type CommissionChainEntry = {
  kind: CommissionChainKind;
  label: string;
  /** Percent this step did produce (WON/INPUT) or would have produced (BEATEN). */
  rate: number;
  state: CommissionChainState;
};

export type CommissionChain = {
  /** Category/global base with no vendor rule or badge applied. */
  standardRate: number;
  standardSource: "CATEGORY" | "GLOBAL_DEFAULT";
  chain: CommissionChainEntry[];
  /** The vendor-wide adjustment actually applied (null when a vendor fixed rate won). */
  adjustment: { mode: "DELTA_POINTS" | "DELTA_PERCENT"; value: number } | null;
};

/**
 * Pure. Explains how `resolved` was reached: which step won, which steps lost
 * (with the rate they would have produced) and which ones fed the winner.
 */
export function buildCommissionChain(
  input: ResolutionInputs,
  resolved: ResolvedCommissionPercent = computeCommissionResolution(input),
): CommissionChain {
  const breakdown = resolved.breakdown!;
  const standardRate = breakdown.baseRate;
  const standardSource = breakdown.baseSource;
  const badgeRate = breakdown.badgeDiscount ? breakdown.afterBadge : null;
  const badgeLabel =
    breakdown.badgeDiscount?.scope === "BADGE_CATEGORY"
      ? "Badge rate (special for this category)"
      : "Badge rate";
  const baseLabel = standardSource === "CATEGORY" ? "Category rate" : "Global default rate";
  const chain: CommissionChainEntry[] = [];

  if (resolved.source === "VENDOR_CATEGORY") {
    chain.push({ kind: "VENDOR_CATEGORY", label: "Vendor + category rate", rate: resolved.rate, state: "WON" });
    // A configured vendor-wide rate still lost to the per-category row; show it.
    if (input.vendorWideRate !== null) {
      chain.push({ kind: "VENDOR", label: "Vendor-wide rate", rate: roundPercent(input.vendorWideRate), state: "BEATEN" });
    }
    if (badgeRate !== null) chain.push({ kind: "BADGE", label: badgeLabel, rate: badgeRate, state: "BEATEN" });
    chain.push({ kind: "BASE", label: baseLabel, rate: standardRate, state: "BEATEN" });
  } else if (resolved.source === "VENDOR" && resolved.adjustment) {
    // Relative adjustment applied on top of the badge-discounted base.
    chain.push({ kind: "VENDOR", label: "Vendor-wide adjustment", rate: resolved.rate, state: "WON" });
    if (badgeRate !== null) chain.push({ kind: "BADGE", label: badgeLabel, rate: badgeRate, state: "INPUT" });
    chain.push({ kind: "BASE", label: baseLabel, rate: standardRate, state: "INPUT" });
  } else if (resolved.source === "VENDOR") {
    chain.push({ kind: "VENDOR", label: "Vendor-wide rate", rate: resolved.rate, state: "WON" });
    if (badgeRate !== null) chain.push({ kind: "BADGE", label: badgeLabel, rate: badgeRate, state: "BEATEN" });
    chain.push({ kind: "BASE", label: baseLabel, rate: standardRate, state: "BEATEN" });
  } else if (resolved.source === "BADGE" || resolved.source === "BADGE_CATEGORY") {
    chain.push({ kind: "BADGE", label: badgeLabel, rate: resolved.rate, state: "WON" });
    chain.push({ kind: "BASE", label: baseLabel, rate: standardRate, state: "INPUT" });
  } else {
    chain.push({ kind: "BASE", label: baseLabel, rate: standardRate, state: "WON" });
  }

  return { standardRate, standardSource, chain, adjustment: resolved.adjustment ?? null };
}

export type CommissionPreload = {
  vendorId: string;
  vendorCategoryRates: Map<string, number>;
  vendorWideRate: number | null;
  adjustment: { mode: string; value: number | string } | null;
  categoryRates: Map<string, number>;
  categoryParents: Map<string, string | null>;
  globalDefault: number;
  badge: {
    id: string;
    name: string;
    rule: { discountType: unknown; discountValue: unknown } | null;
    overrides: Map<string, { discountType: unknown; discountValue: unknown }>;
  } | null;
};

/** Same filters as `resolveBadgeContext`, loaded in one shot for every category. */
async function loadEffectiveBadge(vendorId: string): Promise<CommissionPreload["badge"]> {
  if (!db.vendorBadgeAssignment || !db.vendorBadge || !db.badgeCommissionRule || !db.badgeCategoryOverride) {
    return null;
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
  if (!assignment) return null;

  const badge = await db.vendorBadge.findUnique({ where: { id: assignment.badgeId } });
  if (!badge || !badge.isActive) return null;

  const rule = await db.badgeCommissionRule.findFirst({
    where: { badgeId: badge.id, isActive: true },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  if (!rule) return { id: badge.id, name: badge.name, rule: null, overrides: new Map() };

  const overrides = await db.badgeCategoryOverride.findMany({ where: { ruleId: rule.id } });
  return {
    id: badge.id,
    name: badge.name,
    rule: { discountType: rule.discountType, discountValue: rule.discountValue },
    overrides: new Map(
      (overrides as any[]).map((row) => [
        row.categoryId,
        { discountType: row.discountType, discountValue: row.discountValue },
      ]),
    ),
  };
}

/**
 * Loads every input needed to resolve all of a vendor's categories in a fixed
 * number of queries (5 base + at most 4 badge), independent of category count.
 */
export async function loadCommissionPreload(
  vendorId: string,
  /** Reuse a category tree the caller already loaded (saves one query). */
  categoryParents?: Map<string, string | null>,
): Promise<CommissionPreload> {
  const [vendorRows, adjustment, categoryCommissions, categoryRows, globalDefault, badge] = await Promise.all([
    prisma.vendorCommission.findMany({ where: { vendorId } }),
    db.vendorCommissionAdjustment ? db.vendorCommissionAdjustment.findUnique({ where: { vendorId } }) : null,
    prisma.categoryCommission.findMany(),
    categoryParents ? Promise.resolve([]) : prisma.category.findMany({ select: { id: true, parentId: true } }),
    getGlobalDefaultRate(),
    loadEffectiveBadge(vendorId),
  ]);

  const vendorCategoryRates = new Map<string, number>();
  let vendorWideRate: number | null = null;
  for (const row of vendorRows as any[]) {
    if (row.categoryId) vendorCategoryRates.set(row.categoryId, roundPercent(row.rate));
    else if (vendorWideRate === null) vendorWideRate = roundPercent(row.rate);
  }
  const categoryRates = new Map<string, number>();
  for (const row of categoryCommissions as any[]) categoryRates.set(row.categoryId, roundPercent(row.rate));
  const parents = categoryParents ?? new Map<string, string | null>();
  if (!categoryParents) {
    for (const row of categoryRows as any[]) parents.set(row.id, row.parentId ?? null);
  }

  return {
    vendorId,
    vendorCategoryRates,
    vendorWideRate,
    adjustment: (adjustment as any) ?? null,
    categoryRates,
    categoryParents: parents,
    globalDefault,
    badge,
  };
}

export type BadgePreloadResult = {
  badge: {
    id: string;
    name: string;
    isActive: boolean;
    hasRule: boolean;
    discountType: BadgeDiscountType | null;
    discountValue: number | null;
  };
  rule: {
    id: string;
    isActive: boolean;
    discountType: BadgeDiscountType;
    discountValue: number;
  } | null;
  preload: CommissionPreload | null;
};

/**
 * Loads a badge-only preload (no vendor overrides or adjustments) in a fixed
 * number of queries so badge rate-check rows share `resolveCommissionForCategory`.
 */
export async function loadCommissionPreloadForBadge(
  badgeId: string,
  categoryParents?: Map<string, string | null>,
): Promise<BadgePreloadResult> {
  if (!db.vendorBadge || !db.badgeCommissionRule || !db.badgeCategoryOverride) {
    throw new CommissionConfigError("Badge tables are unavailable", 500);
  }
  const badge = await db.vendorBadge.findUnique({ where: { id: badgeId } });
  if (!badge) throw new CommissionConfigError("Badge not found", 404);

  const rules = await db.badgeCommissionRule.findMany({
    where: { badgeId: badge.id },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
  });
  const activeRule = (rules as any[]).find((row) => row.isActive) ?? null;
  const displayRule = activeRule ?? (rules as any[])[0] ?? null;

  if (!displayRule) {
    return {
      badge: {
        id: badge.id,
        name: badge.name,
        isActive: Boolean(badge.isActive),
        hasRule: false,
        discountType: null,
        discountValue: null,
      },
      rule: null,
      preload: null,
    };
  }

  const ruleMeta = {
    id: displayRule.id,
    isActive: Boolean(displayRule.isActive),
    discountType: normalizeDiscountType(displayRule.discountType),
    discountValue: roundPercent(displayRule.discountValue ?? 0),
  };

  const shouldApply = Boolean(badge.isActive && activeRule);
  const [overrides, categoryCommissions, categoryRows, globalDefault] = await Promise.all([
    shouldApply ? db.badgeCategoryOverride.findMany({ where: { ruleId: activeRule.id } }) : Promise.resolve([]),
    prisma.categoryCommission.findMany(),
    categoryParents ? Promise.resolve([]) : prisma.category.findMany({ select: { id: true, parentId: true } }),
    getGlobalDefaultRate(),
  ]);

  const categoryRates = new Map<string, number>();
  for (const row of categoryCommissions as any[]) categoryRates.set(row.categoryId, roundPercent(row.rate));
  const parents = categoryParents ?? new Map<string, string | null>();
  if (!categoryParents) {
    for (const row of categoryRows as any[]) parents.set(row.id, row.parentId ?? null);
  }

  return {
    badge: {
      id: badge.id,
      name: badge.name,
      isActive: Boolean(badge.isActive),
      hasRule: true,
      discountType: ruleMeta.discountType,
      discountValue: ruleMeta.discountValue,
    },
    rule: ruleMeta,
    preload: {
      vendorId: "",
      vendorCategoryRates: new Map<string, number>(),
      vendorWideRate: null,
      adjustment: null,
      categoryRates,
      categoryParents: parents,
      globalDefault,
      badge: shouldApply
        ? {
            id: badge.id,
            name: badge.name,
            rule: { discountType: activeRule.discountType, discountValue: activeRule.discountValue },
            overrides: new Map(
              (overrides as any[]).map((row) => [
                row.categoryId,
                { discountType: row.discountType, discountValue: row.discountValue },
              ]),
            ),
          }
        : null,
    },
  };
}

/** In-memory twin of `resolveCategoryRate` (exact, then nearest ancestor). */
export function resolveCategoryRateFromPreload(preload: CommissionPreload, categoryId: string | null): number | null {
  let current = categoryId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const rate = preload.categoryRates.get(current);
    if (rate !== undefined) return roundPercent(rate);
    current = preload.categoryParents.get(current) ?? null;
  }
  return null;
}

/** In-memory twin of `resolveBadgeContext`'s discount selection. */
function resolveBadgeDiscountFromPreload(
  preload: CommissionPreload,
  categoryId: string | null,
): BadgeDiscountInput | null {
  const badge = preload.badge;
  if (!badge || !badge.rule) return null;
  const override = categoryId ? badge.overrides.get(categoryId) : undefined;
  if (override) {
    return { id: badge.id, discountType: override.discountType, discountValue: override.discountValue, scope: "BADGE_CATEGORY" };
  }
  return { id: badge.id, discountType: badge.rule.discountType, discountValue: badge.rule.discountValue, scope: "BADGE" };
}

export type CommissionCategoryResolution = {
  resolved: ResolvedCommissionPercent;
  chain: CommissionChain;
};

/** Resolves one category from a preload. Pure in-memory; no queries. */
export function resolveCommissionForCategory(
  preload: CommissionPreload,
  categoryId: string | null,
): CommissionCategoryResolution {
  const input: ResolutionInputs = {
    vendorCategoryRate: categoryId ? (preload.vendorCategoryRates.get(categoryId) ?? null) : null,
    vendorWideRate: preload.vendorWideRate,
    adjustment: preload.adjustment,
    categoryRate: resolveCategoryRateFromPreload(preload, categoryId),
    globalDefault: preload.globalDefault,
    badge: resolveBadgeDiscountFromPreload(preload, categoryId),
  };
  const resolved = computeCommissionResolution(input);
  return { resolved, chain: buildCommissionChain(input, resolved) };
}

/**
 * Resolves the effective rate in PERCENT with the full step-by-step chain.
 * Used by the admin rate checker; order accounting uses the faster
 * `resolveVendorCommissionPercent` (which short-circuits vendor overrides).
 */
export async function resolveCommissionBreakdown(
  vendorId: string,
  categoryId: string | null,
): Promise<ResolvedCommissionPercent> {
  const [vendorCategory, vendorWide, adjustmentRow, badge, categoryRate] = await Promise.all([
    categoryId
      ? prisma.vendorCommission.findUnique({ where: { vendorId_categoryId: { vendorId, categoryId } } })
      : Promise.resolve(null),
    prisma.vendorCommission.findFirst({ where: { vendorId, categoryId: null } }),
    db.vendorCommissionAdjustment
      ? db.vendorCommissionAdjustment.findUnique({ where: { vendorId } })
      : Promise.resolve(null),
    resolveBadgeContext(vendorId, categoryId),
    resolveCategoryRate(categoryId),
  ]);
  const globalDefault = categoryRate !== null ? 0 : await getGlobalDefaultRate();
  return computeCommissionResolution({
    vendorCategoryRate: vendorCategory ? Number(vendorCategory.rate) : null,
    vendorWideRate: vendorWide ? Number(vendorWide.rate) : null,
    adjustment: adjustmentRow,
    categoryRate,
    globalDefault,
    badge: badge.discount,
  });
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
  const globalDefault = categoryRate !== null ? 0 : await getGlobalDefaultRate();

  return computeCommissionResolution({
    vendorCategoryRate: null,
    vendorWideRate: null,
    adjustment: adjustmentRow,
    categoryRate,
    globalDefault,
    badge: badge.discount,
  });
}

/**
 * Vendor-wide bulk variant of `resolveVendorCommissionPercent(vendorId, null)`
 * for admin lists/overview. Runs the same pure resolution core, but preloads
 * assignments/rules so it costs six queries instead of ~seven per vendor.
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
    // Mirrors the per-line fast path for a vendor-wide fixed row: it wins
    // before the badge chain is even evaluated.
    if (fixedRow) {
      rates.set(vendorId, { rate: roundPercent(fixedRow.rate), source: "VENDOR", adjustment: null });
      continue;
    }

    const assignment = latestAssignment.get(vendorId);
    const badge = assignment ? badgeById.get(assignment.badgeId) : null;
    const activeBadge = badge?.isActive ? badge : null;
    const rule = activeBadge ? ruleByBadge.get(activeBadge.id) : null;

    // Vendor-wide and category-less: no category rate or badge category
    // override can apply, so the base is the global default.
    rates.set(
      vendorId,
      computeCommissionResolution({
        vendorCategoryRate: null,
        vendorWideRate: null,
        adjustment: adjustmentByVendor.get(vendorId) ?? null,
        categoryRate: null,
        globalDefault,
        badge: rule
          ? { id: activeBadge.id, discountType: rule.discountType, discountValue: rule.discountValue, scope: "BADGE" }
          : null,
      }),
    );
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
