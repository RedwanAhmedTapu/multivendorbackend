// Admin commission configuration: global default/VAT, category-wise rates,
// vendor overrides + adjustments, bulk apply, history and Excel dry-run.
// Rates are percent (0-100) at every boundary here.
import { randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma.ts";
import {
  assertPercent,
  clampPercent,
  CommissionConfigError,
  getGlobalDefaultRate,
  loadCommissionPreload,
  loadCommissionPreloadForBadge,
  normalizeDiscountType,
  recordRateChange,
  resolveCommissionBreakdown,
  resolveCommissionForCategory,
  resolveVendorCommissionPercent,
  resolveVendorCommissionPercentsBulk,
  roundPercent,
  type CommissionChain,
  type CommissionPreload,
} from "./commission-rate.service.ts";

const db = prisma as any;

export const PATH_SEPARATOR = " > ";
const MAX_EXCEL_ROWS = 2000;

/* ─── category paths ─────────────────────────────────────────────────────── */

type FlatCategory = { id: string; name: string; parentId: string | null };

export async function loadCategoryPaths() {
  const cats: FlatCategory[] = await prisma.category.findMany({ select: { id: true, name: true, parentId: true } });
  const byId = new Map(cats.map((c) => [c.id, c]));
  const pathOf = (c: FlatCategory): string => {
    const parts: string[] = [];
    let cur: FlatCategory | undefined = c;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.name);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(PATH_SEPARATOR);
  };
  const children = new Map<string, string[]>();
  for (const c of cats) {
    if (!c.parentId) continue;
    children.set(c.parentId, [...(children.get(c.parentId) ?? []), c.id]);
  }
  return {
    cats,
    byId,
    pathOf,
    isLeaf: (id: string) => (children.get(id)?.length ?? 0) === 0,
    childrenOf: (id: string) => children.get(id) ?? [],
    descendantsOf: (id: string): string[] => {
      const out: string[] = [];
      const stack = [id];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const child of children.get(cur) ?? []) {
          out.push(child);
          stack.push(child);
        }
      }
      return out;
    },
  };
}

/* ─── global settings ────────────────────────────────────────────────────── */

export async function getCommissionSettings() {
  const rows = await prisma.platformSettings.findMany({
    where: { key: { in: ["commission_default_rate", "commission_vat_rate"] } },
  });
  const map = new Map(rows.map((r) => [r.key, r]));
  const def = map.get("commission_default_rate");
  if (!def) {
    throw new CommissionConfigError("platform_settings key 'commission_default_rate' is missing");
  }
  const vat = map.get("commission_vat_rate");
  return {
    defaultRate: assertPercent(def.value, "commission_default_rate"),
    vatRate: vat?.value ?? null,
    updatedAt: def.updatedAt,
  };
}

export async function updateCommissionSetting(
  input: { key: "default" | "vat"; value: string | number },
  actorId?: string | null,
) {
  const settingKey = input.key === "default" ? "commission_default_rate" : "commission_vat_rate";
  const existing = await prisma.platformSettings.findUnique({ where: { key: settingKey } });
  if (!existing) throw new CommissionConfigError(`platform_settings key '${settingKey}' is missing`);

  if (input.key === "default") {
    const newRate = assertPercent(input.value, "Commission default rate");
    const oldRate = assertPercent(existing.value, "commission_default_rate");
    if (newRate === oldRate) return { defaultRate: newRate, changed: false };

    await prisma.$transaction(async (tx) => {
      await tx.platformSettings.update({ where: { key: settingKey }, data: { value: String(newRate) } });
      await recordRateChange(
        { scope: "GLOBAL_DEFAULT", oldRate, newRate, source: "MANUAL", targetId: settingKey, actorId },
        tx,
      );
    });
    return { defaultRate: newRate, changed: true };
  }

  const raw = String(input.value).trim();
  if (raw !== "same_as_line_tax") assertPercent(raw, "Commission VAT rate");
  await prisma.platformSettings.update({ where: { key: settingKey }, data: { value: raw } });
  await prisma.auditLog.create({
    data: {
      action: "COMMISSION_VAT_SETTING_CHANGE",
      entity: "PlatformSettings",
      entityId: existing.id,
      userId: actorId ?? null,
      oldData: { value: existing.value },
      newData: { value: raw },
    },
  });
  return { vatRate: raw, changed: raw !== existing.value };
}

/* ─── category-wise rates (Global tab) ───────────────────────────────────── */

export async function getCategoryRates() {
  const ctx = await loadCategoryPaths();
  const [rows, history, globalDefault] = await Promise.all([
    prisma.categoryCommission.findMany(),
    db.commissionRateHistory.findMany({ where: { scope: "CATEGORY" }, orderBy: { createdAt: "desc" }, take: 500 }),
    getGlobalDefaultRate(),
  ]);
  const rateMap = new Map(rows.map((r: any) => [r.categoryId, roundPercent(r.rate)]));
  const lastChange = new Map<string, any>();
  for (const h of history) if (!lastChange.has(h.categoryId)) lastChange.set(h.categoryId, h);

  const build = (parentId: string | null, depth: number): any[] =>
    ctx.cats
      .filter((c) => c.parentId === parentId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => {
        const children = build(c.id, depth + 1);
        const isLeaf = children.length === 0;
        const own = rateMap.get(c.id) ?? null;
        let effective = own;
        let inheritedFrom: string | null = null;
        if (isLeaf && own === null) {
          // nearest ancestor or global default (resolved lazily below for display only)
          let cur = c.parentId;
          while (cur) {
            const r = rateMap.get(cur);
            if (r !== undefined) {
              effective = r;
              inheritedFrom = ctx.pathOf(ctx.byId.get(cur)!);
              break;
            }
            cur = ctx.byId.get(cur)?.parentId ?? null;
          }
          if (effective === null) {
            effective = globalDefault;
            inheritedFrom = "Global default";
          }
        }
        const change = lastChange.get(c.id);
        return {
          id: c.id,
          name: c.name,
          path: ctx.pathOf(c),
          depth,
          isLeaf,
          currentRate: isLeaf ? effective : own,
          ownRate: own,
          inherited: isLeaf && own === null,
          inheritedFrom,
          lastChange: change
            ? { oldRate: Number(change.oldRate), newRate: Number(change.newRate), delta: Number(change.delta), at: change.createdAt }
            : null,
          children,
        };
      });

  return { tree: build(null, 0), globalDefault, updatedAt: new Date() };
}

export async function setCategoryRate(
  categoryId: string,
  rateInput: unknown,
  actorId?: string | null,
  note?: string | null,
) {
  const ctx = await loadCategoryPaths();
  const category = ctx.byId.get(categoryId);
  if (!category) throw new CommissionConfigError("Category not found");
  if (!ctx.isLeaf(categoryId)) throw new CommissionConfigError("Only leaf categories can carry their own rate");

  const newRate = assertPercent(rateInput, "Category commission rate");
  const existing = await prisma.categoryCommission.findUnique({ where: { categoryId } });
  if (existing && roundPercent(existing.rate) === newRate) return { categoryId, rate: newRate, changed: false };

  await prisma.$transaction(async (tx) => {
    await tx.categoryCommission.upsert({
      where: { categoryId },
      create: { categoryId, rate: newRate, note: note ?? undefined },
      update: { rate: newRate, note: note ?? undefined },
    });
    await recordRateChange(
      {
        scope: "CATEGORY",
        categoryId,
        oldRate: existing ? roundPercent(existing.rate) : null,
        newRate,
        source: "MANUAL",
        note,
        actorId,
      },
      tx,
    );
  });
  return { categoryId, rate: newRate, changed: true, path: ctx.pathOf(category) };
}

/* ─── vendor overrides + adjustments ─────────────────────────────────────── */

async function vendorOverrideSummary(vendorId: string) {
  const [overrides, adjustment] = await Promise.all([
    prisma.vendorCommission.findMany({ where: { vendorId } }),
    db.vendorCommissionAdjustment.findUnique({ where: { vendorId } }),
  ]);
  return { overrides, adjustment };
}

export async function listVendorsWithRates(query: {
  search?: string;
  status?: string;
  page?: number;
  limit?: number;
}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const where: any = {};
  if (query.status) where.status = query.status;
  if (query.search) {
    where.OR = [
      { storeName: { contains: query.search, mode: "insensitive" } },
      { email: { contains: query.search, mode: "insensitive" } },
      { id: { contains: query.search } },
    ];
  }
  const [total, vendors] = await Promise.all([
    prisma.vendor.count({ where }),
    prisma.vendor.findMany({
      where,
      select: { id: true, storeName: true, email: true, status: true, currentCommissionRate: true },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);

  const ids = vendors.map((vendor) => vendor.id);
  const [{ rates, globalDefault }, commissionRows, assignments, badges, rules] = await Promise.all([
    resolveVendorCommissionPercentsBulk(ids),
    prisma.vendorCommission.findMany({ where: { vendorId: { in: ids } } }),
    db.vendorBadgeAssignment ? db.vendorBadgeAssignment.findMany({ where: { vendorId: { in: ids } } }) : [],
    db.vendorBadge ? db.vendorBadge.findMany() : [],
    db.badgeCommissionRule ? db.badgeCommissionRule.findMany() : [],
  ]);

  const badgeById = new Map<string, any>(badges.map((badge: any) => [badge.id, badge]));
  const assignmentByVendor = new Map<string, any>(assignments.map((row: any) => [row.vendorId, row]));
  const ruleByBadge = new Map<string, any>();
  for (const rule of [...(rules as any[])].sort(
    (a: any, b: any) =>
      (b.priority ?? 0) - (a.priority ?? 0) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  )) {
    if (!ruleByBadge.has(rule.badgeId)) ruleByBadge.set(rule.badgeId, rule);
  }

  const rows = vendors.map((vendor) => {
    const resolved = rates.get(vendor.id)!;
    const overrides = commissionRows.filter((row: any) => row.vendorId === vendor.id);
    const badge = badgeById.get(assignmentByVendor.get(vendor.id)?.badgeId);
    const badgeRule = badge ? ruleByBadge.get(badge.id) : null;
    return {
      id: vendor.id,
      storeName: vendor.storeName,
      email: vendor.email,
      status: vendor.status,
      effectiveRate: resolved.rate,
      // Rate before the vendor-wide relative adjustment, so the UI can show
      // "+2% of base (= +0.2 pt)" without a second request.
      baseRate: resolved.breakdown?.afterBadge ?? resolved.rate,
      source: resolved.source,
      adjustment: resolved.adjustment,
      overrideCount: overrides.filter((row: any) => row.categoryId !== null).length,
      hasVendorWideOverride: overrides.some((row: any) => row.categoryId === null),
      badge: badge
        ? {
            id: badge.id,
            name: badge.name,
            discountType: normalizeDiscountType(badgeRule?.discountType),
            discountValue: roundPercent(badgeRule?.discountValue ?? 0),
          }
        : null,
    };
  });

  return { rows, total, page, limit, pages: Math.ceil(total / limit) || 0, globalDefault };
}

export async function getVendorCommissionDetail(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, storeName: true, email: true, status: true },
  });
  if (!vendor) throw new CommissionConfigError("Vendor not found");

  const ctx = await loadCategoryPaths();
  const [{ overrides, adjustment }, resolved, assignment] = await Promise.all([
    vendorOverrideSummary(vendorId),
    resolveCommissionBreakdown(vendorId, null),
    db.vendorBadgeAssignment.findUnique({ where: { vendorId } }),
  ]);
  const badge = assignment ? await db.vendorBadge.findUnique({ where: { id: assignment.badgeId } }) : null;

  return {
    vendor,
    effectiveRate: resolved.rate,
    source: resolved.source,
    adjustment: adjustment ? { mode: adjustment.mode, value: Number(adjustment.value), note: adjustment.note } : null,
    breakdown: resolved.breakdown ?? null,
    badge: badge ? { id: badge.id, name: badge.name } : null,
    overrides: overrides.map((o: any) => ({
      id: o.id,
      categoryId: o.categoryId,
      categoryPath: o.categoryId ? ctx.pathOf(ctx.byId.get(o.categoryId)!) : "Vendor-wide",
      rate: roundPercent(o.rate),
      note: o.note,
      updatedAt: o.updatedAt ?? o.createdAt,
    })),
    history: await db.commissionRateHistory.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  };
}

/** Rate checker: the full resolution chain for one vendor + category. */
export async function getRateCheck(vendorId: string, categoryId: string | null) {
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true, storeName: true } });
  if (!vendor) throw new CommissionConfigError("Vendor not found");
  let category: { id: string; path: string } | null = null;
  if (categoryId) {
    const ctx = await loadCategoryPaths();
    if (!ctx.byId.has(categoryId)) throw new CommissionConfigError("Category not found");
    category = { id: categoryId, path: ctx.pathOf(ctx.byId.get(categoryId)!) };
  }
  const resolved = await resolveCommissionBreakdown(vendorId, categoryId);
  return {
    vendor,
    category,
    source: resolved.source,
    effectiveRate: resolved.rate,
    amountOn10000: roundPercent((10000 * resolved.rate) / 100),
    adjustment: resolved.adjustment ?? null,
    breakdown: resolved.breakdown ?? null,
  };
}

/* ─── rate checker: every leaf category for one vendor ───────────────────── */

export type RateCheckPayBy = "VENDOR_WIDE" | "VENDOR_SPECIFIC" | "BADGE" | "STANDARD";

function formatRateAdjustment(adjustment: CommissionChain["adjustment"]): string | null {
  if (!adjustment) return null;
  const value = roundPercent(adjustment.value);
  const signed = value > 0 ? `+${value}` : String(value);
  return adjustment.mode === "DELTA_PERCENT" ? `${signed}% of the base` : `${signed} pts`;
}

/** Mirrors the badge discount check in `computeCommissionResolution` (value > 0). */
function preloadBadgeApplies(preload: CommissionPreload): boolean {
  const badge = preload.badge;
  if (!badge) return false;
  const rule = badge.rule;
  if (!rule) return false;
  if (clampPercent(Number(rule.discountValue) || 0) > 0) return true;
  for (const override of badge.overrides.values()) {
    if (clampPercent(Number(override.discountValue) || 0) > 0) return true;
  }
  return false;
}

function describePayBy(preload: CommissionPreload, payBy: RateCheckPayBy, withBadge: boolean): string {
  const categoryCount = preload.vendorCategoryRates.size;
  const plural = (n: number) => `${n} categor${n === 1 ? "y" : "ies"}`;
  if (payBy === "VENDOR_WIDE") {
    return categoryCount > 0
      ? `Vendor-wide rate of ${preload.vendorWideRate}% applies everywhere; ${plural(categoryCount)} also have their own rate.`
      : `Vendor-wide rate of ${preload.vendorWideRate}% applies to every category.`;
  }
  if (payBy === "VENDOR_SPECIFIC") {
    return `Vendor-specific rates on ${plural(categoryCount)}; other categories follow ${withBadge ? "the badge discount" : "category and global rates"}.`;
  }
  if (payBy === "BADGE" && preload.badge) {
    const rule = preload.badge.rule!;
    const type = normalizeDiscountType(rule.discountType);
    const value = clampPercent(Number(rule.discountValue) || 0);
    const effect =
      value > 0 ? `${value} ${type === "PERCENT" ? "% of the base" : "points"}` : "category-specific overrides";
    return `${preload.badge.name} badge takes ${effect} off the category or global rate.`;
  }
  return "No vendor-specific rate or badge — every category follows the platform category rate or the global default.";
}

export const RATE_CHECK_RULES = [
  "VENDOR_CATEGORY",
  "VENDOR",
  "BADGE",
  "BADGE_CATEGORY",
  "CATEGORY",
  "GLOBAL_DEFAULT",
] as const;
export type RateCheckRuleFilter = (typeof RATE_CHECK_RULES)[number];

export const RATE_CHECK_CHANGES = ["lower", "higher", "same"] as const;
export type RateCheckChangeFilter = (typeof RATE_CHECK_CHANGES)[number];

export type RateCheckQuery = {
  search?: string;
  onlyDifferent?: boolean;
  rule?: string;
  change?: string;
  page?: number;
  limit?: number;
};

type NormalizedRateCheckQuery = {
  search: string;
  onlyDifferent: boolean;
  rule: RateCheckRuleFilter | null;
  change: RateCheckChangeFilter | null;
  page: number;
  limit: number;
};

function normalizeRateCheckQuery(query: RateCheckQuery, strictPagination: boolean): NormalizedRateCheckQuery {
  let rule: RateCheckRuleFilter | null = null;
  if (query.rule !== undefined && query.rule !== "") {
    if (!(RATE_CHECK_RULES as readonly string[]).includes(query.rule)) {
      throw new CommissionConfigError("Invalid rule filter", 400);
    }
    rule = query.rule as RateCheckRuleFilter;
  }

  let change: RateCheckChangeFilter | null = null;
  if (query.change !== undefined && query.change !== "") {
    if (!(RATE_CHECK_CHANGES as readonly string[]).includes(query.change)) {
      throw new CommissionConfigError("Invalid change filter", 400);
    }
    change = query.change as RateCheckChangeFilter;
  }

  let page: number;
  let limit: number;
  if (strictPagination) {
    if (query.page !== undefined) {
      if (!Number.isInteger(query.page) || query.page < 1) {
        throw new CommissionConfigError("page must be an integer >= 1", 400);
      }
      page = query.page;
    } else {
      page = 1;
    }
    if (query.limit !== undefined) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
        throw new CommissionConfigError("limit must be an integer between 1 and 100", 400);
      }
      limit = query.limit;
    } else {
      limit = 25;
    }
  } else {
    page = Math.max(1, Number(query.page) || 1);
    limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  }

  return {
    search: query.search?.trim().toLowerCase() ?? "",
    onlyDifferent: Boolean(query.onlyDifferent),
    rule,
    change,
    page,
    limit,
  };
}

function buildRateCheckRows(ctx: Awaited<ReturnType<typeof loadCategoryPaths>>, preload: CommissionPreload) {
  return ctx.cats
    .filter((category) => ctx.isLeaf(category.id))
    .map((category) => {
      const { resolved, chain } = resolveCommissionForCategory(preload, category.id);
      const preAdjustmentRate = resolved.adjustment ? resolved.breakdown!.afterBadge : resolved.rate;
      return {
        categoryId: category.id,
        categoryPath: ctx.pathOf(category),
        standardRate: chain.standardRate,
        finalRate: resolved.rate,
        delta: roundPercent(preAdjustmentRate - chain.standardRate),
        adjustmentNote: formatRateAdjustment(chain.adjustment),
        winner: resolved.source,
        chain: chain.chain,
      };
    })
    .sort((a, b) => a.categoryPath.localeCompare(b.categoryPath));
}

function filterAndPaginateRateCheck<
  T extends { categoryPath: string; delta: number; winner: string },
>(rows: T[], query: NormalizedRateCheckQuery) {
  const scoped = rows.filter(
    (row) => (!query.search || row.categoryPath.toLowerCase().includes(query.search)) && (!query.rule || row.winner === query.rule),
  );

  const lower = scoped.filter((row) => row.delta < 0).length;
  const higher = scoped.filter((row) => row.delta > 0).length;
  const same = scoped.filter((row) => row.delta === 0).length;

  const filtered = scoped.filter((row) => {
    if (query.onlyDifferent && row.delta === 0) return false;
    if (query.change === "lower" && !(row.delta < 0)) return false;
    if (query.change === "higher" && !(row.delta > 0)) return false;
    if (query.change === "same" && row.delta !== 0) return false;
    return true;
  });

  const total = filtered.length;
  const start = (query.page - 1) * query.limit;
  return {
    rows: filtered.slice(start, start + query.limit),
    lower,
    higher,
    same,
    page: query.page,
    limit: query.limit,
    total,
    pages: Math.ceil(total / query.limit) || 0,
  };
}

/**
 * Rate checker for one vendor across every leaf category. Queries are fixed:
 * vendor + category tree + 4 preload reads (+ up to 4 badge reads), never one
 * per category. Summary counts are computed over search + rule before
 * change, onlyDifferent and pagination.
 */
export async function getVendorRateCheck(vendorId: string, query: RateCheckQuery = {}) {
  const normalized = normalizeRateCheckQuery(query, false);
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true, storeName: true } });
  if (!vendor) throw new CommissionConfigError("Vendor not found");

  const ctx = await loadCategoryPaths();
  const preload = await loadCommissionPreload(
    vendorId,
    new Map(ctx.cats.map((category) => [category.id, category.parentId ?? null])),
  );

  const allRows = buildRateCheckRows(ctx, preload);
  const paged = filterAndPaginateRateCheck(allRows, normalized);

  const withBadge = preloadBadgeApplies(preload);
  const payBy: RateCheckPayBy =
    preload.vendorWideRate !== null
      ? "VENDOR_WIDE"
      : preload.vendorCategoryRates.size > 0
        ? "VENDOR_SPECIFIC"
        : withBadge
          ? "BADGE"
          : "STANDARD";

  const adjustment =
    preload.vendorWideRate === null && preload.adjustment
      ? {
          mode: (preload.adjustment.mode === "DELTA_PERCENT" ? "DELTA_PERCENT" : "DELTA_POINTS") as
            | "DELTA_POINTS"
            | "DELTA_PERCENT",
          value: roundPercent(Number(preload.adjustment.value)),
        }
      : null;

  return {
    vendor: { id: vendor.id, name: vendor.storeName },
    summary: {
      payBy,
      badgeName: withBadge ? preload.badge!.name : null,
      detail: describePayBy(preload, payBy, withBadge),
      lower: paged.lower,
      higher: paged.higher,
      same: paged.same,
      adjustment,
    },
    rows: paged.rows,
    page: paged.page,
    limit: paged.limit,
    total: paged.total,
    pages: paged.pages,
  };
}

/**
 * Rate checker for one badge across every leaf category (vendor-specific
 * rates and adjustments are excluded). Fixed number of queries.
 */
export async function getBadgeRateCheck(badgeId: string, query: RateCheckQuery = {}) {
  const normalized = normalizeRateCheckQuery(query, true);
  const ctx = await loadCategoryPaths();
  const badgeResult = await loadCommissionPreloadForBadge(
    badgeId,
    new Map(ctx.cats.map((category) => [category.id, category.parentId ?? null])),
  );

  if (!badgeResult.preload) {
    return {
      badge: badgeResult.badge,
      rule: badgeResult.rule,
      summary: {
        payBy: "BADGE" as const,
        badgeName: badgeResult.badge.name,
        detail: "No discount rule is configured for this badge yet.",
        lower: 0,
        higher: 0,
        same: 0,
        adjustment: null,
      },
      rows: [],
      page: normalized.page,
      limit: normalized.limit,
      total: 0,
      pages: 0,
    };
  }

  const allRows = buildRateCheckRows(ctx, badgeResult.preload);
  const paged = filterAndPaginateRateCheck(allRows, normalized);

  let detail: string;
  if (!badgeResult.badge.isActive) {
    detail = `${badgeResult.badge.name} badge is inactive — vendors currently pay the standard category or global rate.`;
  } else if (!badgeResult.rule?.isActive) {
    detail = `Discount rule for ${badgeResult.badge.name} is disabled — vendors currently pay the standard category or global rate.`;
  } else {
    const value = badgeResult.rule.discountValue;
    const effect =
      value > 0
        ? badgeResult.rule.discountType === "PERCENT"
          ? `${value}% of the base`
          : `${value}% off every category`
        : "category-specific overrides";
    detail = `${badgeResult.badge.name} badge takes ${effect} off the category or global rate.`;
  }

  return {
    badge: badgeResult.badge,
    rule: badgeResult.rule,
    summary: {
      payBy: "BADGE" as const,
      badgeName: badgeResult.badge.name,
      detail,
      lower: paged.lower,
      higher: paged.higher,
      same: paged.same,
      adjustment: null,
    },
    rows: paged.rows,
    page: paged.page,
    limit: paged.limit,
    total: paged.total,
    pages: paged.pages,
  };
}

export async function setVendorCommission(input: {
  vendorId: string;
  categoryId?: string | null;
  rate?: number;
  mode?: "DELTA_POINTS" | "DELTA_PERCENT";
  value?: number;
  note?: string | null;
  actorId?: string | null;
  source?: "MANUAL" | "BULK";
  batchId?: string | null;
}) {
  const { vendorId } = input;
  const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
  if (!vendor) throw new CommissionConfigError("Vendor not found");

  if (input.mode) {
    const value = Number(input.value);
    if (!Number.isFinite(value) || value < -100 || value > 100) {
      throw new CommissionConfigError("Adjustment must be between -100 and 100");
    }
    const before = await resolveVendorCommissionPercent(vendorId, null);
    const adjustment = await db.vendorCommissionAdjustment.upsert({
      where: { vendorId },
      create: { vendorId, mode: input.mode, value, note: input.note ?? null },
      update: { mode: input.mode, value, note: input.note ?? null },
    });
    const after = await resolveVendorCommissionPercent(vendorId, null);
    await recordRateChange({
      scope: "VENDOR",
      vendorId,
      oldRate: before.rate,
      newRate: after.rate,
      source: input.source ?? "MANUAL",
      batchId: input.batchId ?? null,
      note: input.note ?? `${input.mode} ${value}`,
      actorId: input.actorId,
    });
    return { adjustment: { mode: adjustment.mode, value: Number(adjustment.value) }, effectiveRate: after.rate };
  }

  const categoryId = input.categoryId ?? null;
  const newRate = assertPercent(input.rate, "Vendor commission rate");
  if (categoryId) {
    const ctx = await loadCategoryPaths();
    if (!ctx.byId.has(categoryId)) throw new CommissionConfigError("Category not found");
  }

  const existing = await prisma.vendorCommission.findFirst({ where: { vendorId, categoryId } });
  if (existing && roundPercent(existing.rate) === newRate) {
    return { categoryId, rate: newRate, changed: false };
  }

  const before = await resolveVendorCommissionPercent(vendorId, categoryId);
  await prisma.$transaction(async (tx) => {
    // findFirst + create/update: a composite unique input cannot express
    // categoryId = NULL, and the partial unique index now guards duplicates.
    if (existing) {
      await (tx as any).vendorCommission.update({
        where: { id: existing.id },
        data: { rate: newRate, note: input.note ?? null },
      });
    } else {
      await (tx as any).vendorCommission.create({
        data: { vendorId, categoryId, rate: newRate, note: input.note ?? null, source: "MANUAL" },
      });
    }
    if (!categoryId) {
      await tx.vendor.update({ where: { id: vendorId }, data: { currentCommissionRate: newRate } });
      // A fixed vendor-wide rate supersedes a relative adjustment.
      await (tx as any).vendorCommissionAdjustment.deleteMany({ where: { vendorId } });
    }
    await recordRateChange(
      {
        scope: categoryId ? "VENDOR_CATEGORY" : "VENDOR",
        vendorId,
        categoryId,
        oldRate: before.rate,
        newRate,
        source: input.source ?? "MANUAL",
        batchId: input.batchId ?? null,
        note: input.note,
        actorId: input.actorId,
      },
      tx,
    );
  });
  return { categoryId, rate: newRate, changed: true };
}

export async function removeVendorCommission(
  vendorId: string,
  categoryId: string | null,
  actorId?: string | null,
) {
  const existing = await prisma.vendorCommission.findFirst({ where: { vendorId, categoryId } });
  if (!existing) return { removed: false };
  const before = await resolveVendorCommissionPercent(vendorId, categoryId);
  await prisma.$transaction(async (tx) => {
    await tx.vendorCommission.delete({ where: { id: existing.id } });
    if (!categoryId) await tx.vendor.update({ where: { id: vendorId }, data: { currentCommissionRate: 0 } });
    await recordRateChange(
      {
        scope: categoryId ? "VENDOR_CATEGORY" : "VENDOR",
        vendorId,
        categoryId,
        oldRate: before.rate,
        newRate: null,
        source: "MANUAL",
        note: "Override removed",
        actorId,
      },
      tx,
    );
  });
  return { removed: true };
}

export async function removeVendorAdjustment(vendorId: string, actorId?: string | null) {
  const existing = await db.vendorCommissionAdjustment.findUnique({ where: { vendorId } });
  if (!existing) return { removed: false };
  const before = await resolveVendorCommissionPercent(vendorId, null);
  await db.vendorCommissionAdjustment.delete({ where: { vendorId } });
  const after = await resolveVendorCommissionPercent(vendorId, null);
  await recordRateChange({
    scope: "VENDOR",
    vendorId,
    oldRate: before.rate,
    newRate: after.rate,
    source: "MANUAL",
    note: "Adjustment removed",
    actorId,
  });
  return { removed: true };
}

/* ─── bulk vendor apply ──────────────────────────────────────────────────── */

export type BulkCommissionInput = {
  vendorIds: string[];
  target: "ALL" | "CATEGORIES";
  categoryIds?: string[];
  mode: "FIXED" | "DELTA_POINTS" | "DELTA_PERCENT";
  value: number;
  note?: string | null;
};

export async function previewBulkCommission(input: BulkCommissionInput) {
  if (!input.vendorIds?.length) throw new CommissionConfigError("Select at least one vendor");
  const vendors = await prisma.vendor.findMany({
    where: { id: { in: input.vendorIds.slice(0, 200) } },
    select: { id: true, storeName: true },
  });
  const categories = input.target === "CATEGORIES" ? (input.categoryIds ?? []).slice(0, 30) : [null];
  const ctx = await loadCategoryPaths();
  const rows = [];
  for (const vendor of vendors.slice(0, 5)) {
    for (const categoryId of categories) {
      const before = await resolveVendorCommissionPercent(vendor.id, categoryId);
      const after =
        input.mode === "FIXED"
          ? clampPercent(input.value)
          : input.mode === "DELTA_POINTS"
            ? clampPercent(before.rate + input.value)
            : clampPercent(before.rate + (before.rate * input.value) / 100);
      rows.push({
        vendorId: vendor.id,
        vendorName: vendor.storeName,
        categoryId,
        categoryPath: categoryId ? ctx.pathOf(ctx.byId.get(categoryId)!) : "Vendor-wide",
        oldRate: before.rate,
        newRate: after,
        delta: roundPercent(after - before.rate),
      });
    }
  }
  return { sample: rows, vendorCount: vendors.length, batchId: randomUUID() };
}

export async function applyBulkCommission(input: BulkCommissionInput, actorId?: string | null) {
  const preview = await previewBulkCommission(input);
  const batchId = preview.batchId;
  let updated = 0;
  for (const vendorId of input.vendorIds) {
    if (input.target === "ALL") {
      if (input.mode === "FIXED") {
        await setVendorCommission({ vendorId, rate: input.value, note: input.note ?? null, actorId, source: "BULK", batchId });
      } else {
        await setVendorCommission({
          vendorId,
          mode: input.mode,
          value: input.value,
          note: input.note ?? null,
          actorId,
          source: "BULK",
          batchId,
        });
      }
      updated += 1;
      continue;
    }
    for (const categoryId of input.categoryIds ?? []) {
      if (input.mode === "FIXED") {
        await setVendorCommission({
          vendorId,
          categoryId,
          rate: input.value,
          note: input.note ?? null,
          actorId,
          source: "BULK",
          batchId,
        });
      } else {
        const before = await resolveVendorCommissionPercent(vendorId, categoryId);
        const after =
          input.mode === "DELTA_POINTS"
            ? clampPercent(before.rate + input.value)
            : clampPercent(before.rate + (before.rate * input.value) / 100);
        await setVendorCommission({
          vendorId,
          categoryId,
          rate: after,
          note: input.note ?? null,
          actorId,
          source: "BULK",
          batchId,
        });
      }
      updated += 1;
    }
  }
  return { batchId, updated };
}

/* ─── history ────────────────────────────────────────────────────────────── */

export async function listRateHistory(query: {
  scope?: string;
  categoryId?: string;
  vendorId?: string;
  badgeId?: string;
  source?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const where: any = {};
  if (query.scope) where.scope = query.scope;
  if (query.categoryId) where.categoryId = query.categoryId;
  if (query.vendorId) where.vendorId = query.vendorId;
  if (query.badgeId) where.badgeId = query.badgeId;
  if (query.source) where.source = query.source;
  if (query.from || query.to) {
    where.createdAt = {
      ...(query.from ? { gte: new Date(query.from) } : {}),
      ...(query.to ? { lte: new Date(query.to) } : {}),
    };
  }
  const [total, rows] = await Promise.all([
    db.commissionRateHistory.count({ where }),
    db.commissionRateHistory.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return { rows, total, page, limit, pages: Math.ceil(total / limit) || 0 };
}

/* ─── Excel template + dry-run/apply ─────────────────────────────────────── */

function normalizePath(path: string) {
  return path.split(">").map((p) => p.trim().toLowerCase()).join(" > ");
}

export async function getExcelTemplate() {
  const ctx = await loadCategoryPaths();
  const [rates, globalDefault] = await Promise.all([prisma.categoryCommission.findMany(), getGlobalDefaultRate()]);
  const rateMap = new Map(rates.map((r: any) => [r.categoryId, roundPercent(r.rate)]));
  const inheritedRate = (categoryId: string) => {
    let current = ctx.byId.get(categoryId)?.parentId ?? null;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const rate = rateMap.get(current);
      if (rate !== undefined) return rate;
      current = ctx.byId.get(current)?.parentId ?? null;
    }
    return globalDefault;
  };
  const rows = ctx.cats
    .filter((category) => ctx.isLeaf(category.id))
    .map((category) => ({
      path: ctx.pathOf(category),
      currentRate: rateMap.get(category.id) ?? inheritedRate(category.id),
      inherited: !rateMap.has(category.id),
    }));
  return { rows: rows.sort((a, b) => a.path.localeCompare(b.path)), globalDefault };
}

type ParsedRow = { row: number; path: string; categoryId: string | null; matchedPath?: string; oldRate: number | null; newRate: number; delta: number | null; status: string; message?: string };

async function validateExcelRows(
  rows: { path: string; rate: unknown }[],
  applyToDescendants: boolean,
): Promise<ParsedRow[]> {
  if (!Array.isArray(rows)) throw new CommissionConfigError("Rows must be an array");
  if (rows.length > MAX_EXCEL_ROWS) throw new CommissionConfigError(`Too many rows (max ${MAX_EXCEL_ROWS})`);

  const ctx = await loadCategoryPaths();
  const rates = await prisma.categoryCommission.findMany();
  const rateMap = new Map(rates.map((r: any) => [r.categoryId, roundPercent(r.rate)]));

  const pathIndex = new Map<string, FlatCategory[]>();
  for (const c of ctx.cats) {
    const key = normalizePath(ctx.pathOf(c));
    pathIndex.set(key, [...(pathIndex.get(key) ?? []), c]);
  }

  const seen = new Set<string>();
  const out: ParsedRow[] = rows.map((input, i) => {
    const path = String(input.path ?? "").trim();
    const key = normalizePath(path);
    const base: ParsedRow = { row: i + 2, path, categoryId: null, oldRate: null, newRate: 0, delta: null, status: "OK" };
    const rawRate = input.rate;
    if (rawRate === null || rawRate === undefined || (typeof rawRate === "string" && rawRate.trim() === "")) {
      return { ...base, status: "SKIPPED", message: "No rate provided — row ignored" };
    }
    let newRate: number;
    try {
      newRate = assertPercent(input.rate, "Commission %");
    } catch (err) {
      return { ...base, status: "INVALID", message: (err as Error).message };
    }
    base.newRate = newRate;
    if (!path) return { ...base, status: "NOT_FOUND", message: "Category path is empty" };
    if (seen.has(key)) return { ...base, status: "DUPLICATE", message: "Duplicate path in file" };
    seen.add(key);

    const matches = pathIndex.get(key) ?? [];
    if (matches.length === 0) return { ...base, status: "NOT_FOUND", message: "No category matches this path" };
    if (matches.length > 1) return { ...base, status: "AMBIGUOUS", message: "Multiple sibling categories share this name" };

    const category = matches[0];
    const leaf = ctx.isLeaf(category.id);
    if (!leaf && !applyToDescendants) {
      return { ...base, categoryId: category.id, matchedPath: ctx.pathOf(category), status: "NOT_LEAF", message: "Path is a parent category" };
    }
    base.categoryId = category.id;
    base.matchedPath = ctx.pathOf(category);
    const current = rateMap.get(category.id) ?? null;
    base.oldRate = current;
    base.delta = current === null ? null : roundPercent(newRate - current);
    if (current !== null && current === newRate) base.status = "UNCHANGED";
    return base;
  });
  return out;
}

export async function previewExcel(
  input: { rows: { path: string; rate: unknown }[]; applyToDescendants?: boolean },
) {
  const rows = await validateExcelRows(input.rows, Boolean(input.applyToDescendants));
  const summary = rows.reduce<Record<string, number>>((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});
  return { rows, summary, batchId: randomUUID(), applyToDescendants: Boolean(input.applyToDescendants) };
}

export async function applyExcel(
  input: {
    rows: { path: string; rate: unknown }[];
    applyToDescendants?: boolean;
    batchId?: string;
    note?: string | null;
  },
  actorId?: string | null,
) {
  const checked = await validateExcelRows(input.rows, Boolean(input.applyToDescendants));
  const batchId = input.batchId || randomUUID();
  const ctx = await loadCategoryPaths();
  let applied = 0;

  await prisma.$transaction(async (tx) => {
    for (const row of checked) {
      if (row.status === "UNCHANGED") continue;
      if (row.status !== "OK") continue;
      const targets = ctx.isLeaf(row.categoryId!)
        ? [row.categoryId!]
        : ctx.descendantsOf(row.categoryId!).filter((id) => ctx.isLeaf(id));
      for (const categoryId of targets) {
        const existing = await tx.categoryCommission.findUnique({ where: { categoryId } });
        if (existing && roundPercent(existing.rate) === row.newRate) continue;
        await tx.categoryCommission.upsert({
          where: { categoryId },
          create: { categoryId, rate: row.newRate, note: input.note ?? `Excel ${batchId}` },
          update: { rate: row.newRate, note: input.note ?? `Excel ${batchId}` },
        });
        await recordRateChange(
          {
            scope: "CATEGORY",
            categoryId,
            oldRate: existing ? roundPercent(existing.rate) : null,
            newRate: row.newRate,
            source: "EXCEL",
            batchId,
            note: input.note,
            actorId,
          },
          tx,
        );
        applied += 1;
      }
    }
  });

  return { batchId, applied, skipped: checked.filter((r) => r.status !== "OK").length, rows: checked };
}

/* ─── overview ───────────────────────────────────────────────────────────── */

export async function getCommissionOverview() {
  const [vendors, overrideGroups, badgeRules, lastChange, recent, settings] = await Promise.all([
    prisma.vendor.findMany({ select: { id: true }, take: 500 }),
    prisma.vendorCommission.groupBy({ by: ["vendorId"], where: { categoryId: { not: null } } }),
    db.badgeCommissionRule.count({ where: { isActive: true } }),
    db.commissionRateHistory.findFirst({ orderBy: { createdAt: "desc" } }),
    db.commissionRateHistory.findMany({ orderBy: { createdAt: "desc" }, take: 10 }),
    getCommissionSettings(),
  ]);
  const { rates } = await resolveVendorCommissionPercentsBulk(
    vendors.map((vendor) => vendor.id),
    settings.defaultRate,
  );
  const values = [...rates.values()].map((resolved) => resolved.rate);
  const avg = values.length ? roundPercent(values.reduce((a, b) => a + b, 0) / values.length) : settings.defaultRate;
  return {
    effectiveAverageRate: avg,
    vendorCount: vendors.length,
    vendorOverrideCount: overrideGroups.length,
    badgeRuleCount: badgeRules,
    defaultRate: settings.defaultRate,
    lastChangeAt: lastChange?.createdAt ?? null,
    recentChanges: recent,
  };
}
