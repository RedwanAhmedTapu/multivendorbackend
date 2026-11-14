// src/modules/vendor-performance/scoring.config.ts
//
// Phase 3: every score weight and threshold lives here so the score service is
// a pure function of (metrics, config). The active row in
// vendor_performance_config may override any part of the default; the code
// defaults below remain the fallback when the table is empty or a field is
// invalid.
//
// Scales:
//   linear   – 100 at `at100`, 0 at `at0`, clamped in between (works for both
//              "higher is better" and "lower is better" metrics).
//   cap      – `value / target`, capped at 100 (e.g. qualifiedProductCount).
//   identity – the metric is already a 0-100 percentage.

export type MetricKey =
  | "acceptRate"
  | "medianAcceptMinutes"
  | "onTimeDispatchRate"
  | "vendorCancelRate"
  | "qualifiedProductCount"
  | "avgCompletenessPct"
  | "avgRating"
  | "returnRate"
  | "refundRate"
  | "revenueGrowthPct"
  | "repeatBuyerRate"
  | "kycValidWeightPct"
  | "activeDays30"
  | "lastLoginDays";

export const METRIC_KEYS: readonly MetricKey[] = [
  "acceptRate",
  "medianAcceptMinutes",
  "onTimeDispatchRate",
  "vendorCancelRate",
  "qualifiedProductCount",
  "avgCompletenessPct",
  "avgRating",
  "returnRate",
  "refundRate",
  "revenueGrowthPct",
  "repeatBuyerRate",
  "kycValidWeightPct",
  "activeDays30",
  "lastLoginDays",
];

export type MetricScale = "linear" | "cap" | "identity";

export interface MetricRule {
  key: MetricKey;
  /** Weight inside its group; weights in a group normally sum to 100. */
  weight: number;
  scale: MetricScale;
  at100?: number;
  at0?: number;
  target?: number;
}

export interface ScoreGroup {
  key: string;
  label: string;
  /** Weight inside the overall score (Order 30, Catalog 20, …). */
  weight: number;
  metrics: MetricRule[];
}

export type LetterGrade = "A" | "B" | "C" | "D";

export interface GradeBand {
  grade: LetterGrade;
  min: number;
}

export interface ScoreConfig {
  version: string;
  /** Below this share of available metric weight the grade is NOT_ENOUGH_DATA. */
  notEnoughDataCoveragePct: number;
  /** Numeric overall cap applied when a required KYC document is past grace. */
  atRiskScoreCap: number;
  /** qualifiedProductCount below this raises the CATALOG_INCOMPLETE flag. */
  catalogFlagMinProducts: number;
  /** Descending by `min`. */
  gradeBands: GradeBand[];
  groups: ScoreGroup[];
}

export const DEFAULT_SCORE_CONFIG: ScoreConfig = {
  version: "score-v1",
  notEnoughDataCoveragePct: 40,
  atRiskScoreCap: 49,
  catalogFlagMinProducts: 10,
  gradeBands: [
    { grade: "A", min: 85 },
    { grade: "B", min: 70 },
    { grade: "C", min: 50 },
    { grade: "D", min: 0 },
  ],
  groups: [
    {
      key: "order",
      label: "Order",
      weight: 30,
      metrics: [
        { key: "acceptRate", weight: 40, scale: "linear", at100: 95, at0: 70 },
        { key: "medianAcceptMinutes", weight: 20, scale: "linear", at100: 30, at0: 240 },
        { key: "onTimeDispatchRate", weight: 30, scale: "linear", at100: 95, at0: 70 },
        { key: "vendorCancelRate", weight: 10, scale: "linear", at100: 1, at0: 10 },
      ],
    },
    {
      key: "catalog",
      label: "Catalog",
      weight: 20,
      metrics: [
        { key: "qualifiedProductCount", weight: 50, scale: "cap", target: 10 },
        { key: "avgCompletenessPct", weight: 50, scale: "identity" },
      ],
    },
    {
      key: "customerExperience",
      label: "Customer experience",
      weight: 15,
      metrics: [
        { key: "avgRating", weight: 40, scale: "linear", at100: 4.5, at0: 3 },
        { key: "returnRate", weight: 30, scale: "linear", at100: 3, at0: 15 },
        { key: "refundRate", weight: 30, scale: "linear", at100: 3, at0: 15 },
      ],
    },
    {
      key: "sales",
      label: "Sales",
      weight: 15,
      metrics: [
        { key: "revenueGrowthPct", weight: 50, scale: "linear", at100: 10, at0: -30 },
        { key: "repeatBuyerRate", weight: 50, scale: "linear", at100: 20, at0: 0 },
      ],
    },
    {
      key: "compliance",
      label: "Compliance",
      weight: 15,
      metrics: [{ key: "kycValidWeightPct", weight: 100, scale: "identity" }],
    },
    {
      key: "activity",
      label: "Activity",
      weight: 5,
      metrics: [
        { key: "activeDays30", weight: 50, scale: "linear", at100: 20, at0: 0 },
        { key: "lastLoginDays", weight: 50, scale: "linear", at100: 2, at0: 14 },
      ],
    },
  ],
};

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function normalizeRule(raw: unknown): MetricRule | null {
  const r = asRecord(raw);
  if (!r) return null;
  if (typeof r.key !== "string" || !METRIC_KEYS.includes(r.key as MetricKey)) return null;
  if (!isFiniteNumber(r.weight) || r.weight <= 0) return null;
  if (r.scale !== "linear" && r.scale !== "cap" && r.scale !== "identity") return null;

  const rule: MetricRule = { key: r.key as MetricKey, weight: r.weight, scale: r.scale };
  if (rule.scale === "linear") {
    if (!isFiniteNumber(r.at100) || !isFiniteNumber(r.at0) || r.at100 === r.at0) return null;
    rule.at100 = r.at100;
    rule.at0 = r.at0;
  } else if (rule.scale === "cap") {
    if (!isFiniteNumber(r.target) || r.target <= 0) return null;
    rule.target = r.target;
  }
  return rule;
}

function normalizeGroup(raw: unknown): ScoreGroup | null {
  const r = asRecord(raw);
  if (!r) return null;
  if (typeof r.key !== "string" || !r.key.trim()) return null;
  if (!isFiniteNumber(r.weight) || r.weight <= 0) return null;
  const metrics = Array.isArray(r.metrics)
    ? r.metrics.map(normalizeRule).filter((rule): rule is MetricRule => rule !== null)
    : [];
  if (!metrics.length) return null;
  return {
    key: r.key,
    label: typeof r.label === "string" && r.label.trim() ? r.label : r.key,
    weight: r.weight,
    metrics,
  };
}

function normalizeGradeBands(raw: unknown): GradeBand[] {
  if (!Array.isArray(raw)) return DEFAULT_SCORE_CONFIG.gradeBands;
  const bands: GradeBand[] = [];
  for (const entry of raw) {
    const r = asRecord(entry);
    if (!r || !isFiniteNumber(r.min)) continue;
    if (r.grade !== "A" && r.grade !== "B" && r.grade !== "C" && r.grade !== "D") continue;
    bands.push({ grade: r.grade, min: r.min });
  }
  if (!bands.length) return DEFAULT_SCORE_CONFIG.gradeBands;
  return bands.sort((a, b) => b.min - a.min);
}

/**
 * Merge a stored JSON config over the code defaults. Invalid fields fall back
 * to the default value, so one bad edit can never blank the whole score.
 */
export function resolveScoreConfig(raw: unknown): ScoreConfig {
  const r = asRecord(raw);
  if (!r) return DEFAULT_SCORE_CONFIG;

  const groups = Array.isArray(r.groups)
    ? r.groups.map(normalizeGroup).filter((group): group is ScoreGroup => group !== null)
    : [];

  return {
    version:
      typeof r.version === "string" && r.version.trim()
        ? r.version.trim()
        : DEFAULT_SCORE_CONFIG.version,
    notEnoughDataCoveragePct: isFiniteNumber(r.notEnoughDataCoveragePct)
      ? r.notEnoughDataCoveragePct
      : DEFAULT_SCORE_CONFIG.notEnoughDataCoveragePct,
    atRiskScoreCap: isFiniteNumber(r.atRiskScoreCap)
      ? r.atRiskScoreCap
      : DEFAULT_SCORE_CONFIG.atRiskScoreCap,
    catalogFlagMinProducts: isFiniteNumber(r.catalogFlagMinProducts)
      ? r.catalogFlagMinProducts
      : DEFAULT_SCORE_CONFIG.catalogFlagMinProducts,
    gradeBands: normalizeGradeBands(r.gradeBands),
    groups: groups.length ? groups : DEFAULT_SCORE_CONFIG.groups,
  };
}

export interface ScoreConfigStore {
  vendorPerformanceConfig?: {
    findFirst(args: Record<string, unknown>): Promise<{ config: unknown } | null>;
  };
}

/**
 * Active config row, or the code defaults. A failing lookup (for example a
 * deployment that has not run the Phase 3 migration yet) falls back to the
 * defaults so the metrics snapshot still lands.
 */
export async function loadActiveScoreConfig(db: ScoreConfigStore): Promise<ScoreConfig> {
  const delegate = db.vendorPerformanceConfig;
  if (!delegate?.findFirst) return DEFAULT_SCORE_CONFIG;
  try {
    const row = await delegate.findFirst({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });
    return row ? resolveScoreConfig(row.config) : DEFAULT_SCORE_CONFIG;
  } catch (error) {
    console.warn("[vendor-performance] score config lookup failed; using defaults", error);
    return DEFAULT_SCORE_CONFIG;
  }
}
