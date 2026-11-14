// src/modules/vendor-performance/scoring.ts
//
// Phase 3: pure score engine. No DB, no clock of its own — callers pass the
// metrics and the evaluation instant. Missing metrics are skipped and the
// remaining weights are renormalised, so a vendor without enough data gets a
// NULL score / NOT_ENOUGH_DATA grade instead of a fabricated zero.

import { DAY_MS } from "./metrics.ts";
import {
  DEFAULT_SCORE_CONFIG,
  type GradeBand,
  type MetricKey,
  type MetricRule,
  type ScoreConfig,
} from "./scoring.config.ts";

/** The snapshot metrics the score needs (SnapshotMetrics satisfies this). */
export interface ScoreMetrics {
  orderCount: number;
  acceptRate: number | null;
  medianAcceptMinutes: number | null;
  onTimeDispatchRate: number | null;
  vendorCancelRate: number | null;
  vendorFaultCancelRate: number | null;
  qualifiedProductCount: number | null;
  avgCompletenessPct: number | null;
  revenueGrowthPct: number | null;
  repeatBuyerRate: number | null;
  avgRating: number | null;
  returnRate: number | null;
  refundRate: number | null;
  kycValidWeightPct: number | null;
  lastLoginAt: Date | null;
  activeDays30: number | null;
}

export interface ScoreContext {
  evaluatedAt: Date;
  minimumOrderSample: number;
  /** True when a required document is past expiry + grace (KYC sweep rule). */
  kycExpiredPastGrace: boolean;
}

export type Grade = "A" | "B" | "C" | "D" | "NOT_ENOUGH_DATA" | "AT_RISK";

export type ScoreFlagCode =
  | "CATALOG_INCOMPLETE"
  | "KYC_EXPIRED_PAST_GRACE";

export interface ScoreFlag {
  code: ScoreFlagCode;
  severity: "warning" | "critical";
  message: string;
  value?: number | null;
}

export interface ScoreResult {
  overallScore: number | null;
  grade: Grade;
  /** Share of the configured metric weight that had real data, 0-100. */
  coveragePct: number;
  /** One key per configured group; null when no metric in it had data. */
  groupScores: Record<string, number | null>;
  flags: ScoreFlag[];
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const clamp100 = (value: number) => Math.min(100, Math.max(0, value));

/** Raw value of a metric, or null when it has no data. */
export function metricValue(
  metrics: ScoreMetrics,
  key: MetricKey,
  evaluatedAt: Date,
): number | null {
  if (key === "lastLoginDays") {
    if (!metrics.lastLoginAt) return null;
    return Math.max(0, (evaluatedAt.getTime() - metrics.lastLoginAt.getTime()) / DAY_MS);
  }
  const value = (metrics as unknown as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Map one metric value to its 0-100 sub-score, or null when unavailable. */
export function metricScore(rule: MetricRule, value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  switch (rule.scale) {
    case "linear": {
      if (rule.at100 === undefined || rule.at0 === undefined || rule.at100 === rule.at0) return null;
      return clamp100(((value - rule.at0) / (rule.at100 - rule.at0)) * 100);
    }
    case "cap": {
      if (!rule.target || rule.target <= 0) return null;
      return clamp100((Math.min(Math.max(value, 0), rule.target) / rule.target) * 100);
    }
    case "identity":
      return clamp100(value);
  }
}

/** First band whose `min` is reached; bands are expected descending. */
export function gradeForScore(score: number, bands: readonly GradeBand[]): "A" | "B" | "C" | "D" {
  for (const band of bands) {
    if (score >= band.min) return band.grade;
  }
  return "D";
}

export function computeVendorScore(
  metrics: ScoreMetrics,
  context: ScoreContext,
  config: ScoreConfig = DEFAULT_SCORE_CONFIG,
): ScoreResult {
  let totalWeight = 0;
  let availableWeight = 0;
  let overallAcc = 0;
  let overallWeight = 0;
  const groupScores: Record<string, number | null> = {};

  for (const group of config.groups) {
    let acc = 0;
    let weight = 0;
    for (const rule of group.metrics) {
      totalWeight += group.weight * rule.weight;
      const value = metricValue(metrics, rule.key, context.evaluatedAt);
      const score = metricScore(rule, value);
      if (score === null) continue;
      acc += score * rule.weight;
      weight += rule.weight;
      availableWeight += group.weight * rule.weight;
    }

    if (weight > 0) {
      const groupScore = acc / weight;
      groupScores[group.key] = round1(groupScore);
      overallAcc += groupScore * group.weight;
      overallWeight += group.weight;
    } else {
      groupScores[group.key] = null;
    }
  }

  const coveragePct = totalWeight > 0 ? round1((availableWeight / totalWeight) * 100) : 0;
  const rawOverall = overallWeight > 0 ? overallAcc / overallWeight : null;
  const computed = rawOverall === null ? null : round1(rawOverall);

  const flags: ScoreFlag[] = [];
  const qualified = metrics.qualifiedProductCount ?? 0;
  if (qualified < config.catalogFlagMinProducts) {
    flags.push({
      code: "CATALOG_INCOMPLETE",
      severity: "warning",
      message: `Only ${qualified} of ${config.catalogFlagMinProducts} required products are fully complete.`,
      value: qualified,
    });
  }
  if (context.kycExpiredPastGrace) {
    flags.push({
      code: "KYC_EXPIRED_PAST_GRACE",
      severity: "critical",
      message: "A required KYC document is past its expiry and grace period.",
    });
  }

  const hasEnoughData =
    computed !== null &&
    coveragePct >= config.notEnoughDataCoveragePct &&
    metrics.orderCount >= context.minimumOrderSample;

  const grade: Grade = !hasEnoughData
    ? "NOT_ENOUGH_DATA"
    : context.kycExpiredPastGrace
      ? "AT_RISK"
      : gradeForScore(computed as number, config.gradeBands);

  // A vendor past KYC grace cannot keep a high headline score; the cap is
  // config-driven so the policy can change without a deploy.
  const overallScore =
    computed !== null && context.kycExpiredPastGrace
      ? round1(Math.min(computed, config.atRiskScoreCap))
      : computed;

  return { overallScore, grade, coveragePct, groupScores, flags };
}

// ── Improvement checklist ──────────────────────────────────────────────────

export interface ChecklistContext {
  productsMissingImages?: number;
  productsMissingDescription?: number;
  expiringDocuments?: { label: string; daysLeft: number }[];
  kycStatus?: string | null;
}

/** Every checklist line carries both languages; the UI picks by locale. */
export interface LocalizedText {
  en: string;
  bn: string;
}

export interface ChecklistAction {
  code: string;
  message: LocalizedText;
  /** Higher = more score lost to this gap; used only for ordering. */
  impact: number;
}

const pct = (value: number) => `${round1(value)}%`;
const number = (value: number) => String(round1(value));

function metricActionMessage(
  rule: MetricRule,
  value: number,
  config: ScoreConfig,
): LocalizedText {
  switch (rule.key) {
    case "acceptRate":
      return {
        en: `Accept rate is ${pct(value)} — accept orders promptly (target 95%+).`,
        bn: `Accept rate ${pct(value)} — অর্ডার দ্রুত accept করুন (লক্ষ্য 95%+)।`,
      };
    case "medianAcceptMinutes":
      return {
        en: `Median accept time is ${number(value)} min — respond faster (target ≤30 min).`,
        bn: `Median accept time ${number(value)} মিনিট — দ্রুত respond করুন (লক্ষ্য ≤30 মিনিট)।`,
      };
    case "onTimeDispatchRate":
      return {
        en: `Only ${pct(value)} of orders are dispatched on time (target 95%+).`,
        bn: `শুধু ${pct(value)} অর্ডার সময়মতো dispatch হয়েছে (লক্ষ্য 95%+)।`,
      };
    case "vendorCancelRate":
      return {
        en: `${pct(value)} of orders were cancelled by you (target ≤1%).`,
        bn: `${pct(value)} অর্ডার আপনি cancel করেছেন (লক্ষ্য ≤1%)।`,
      };
    case "vendorFaultCancelRate":
      return {
        en: `${pct(value)} of orders were cancelled because of the vendor (stock/vendor unable; target ≤1%).`,
        bn: `${pct(value)} অর্ডার vendor-এর কারণে cancel হয়েছে (stock/vendor unable; লক্ষ্য ≤1%)।`,
      };
    case "qualifiedProductCount": {
      const target = rule.target ?? config.catalogFlagMinProducts;
      const missing = Math.max(0, Math.ceil(target) - Math.floor(value));
      return {
        en: `Only ${Math.floor(value)} of ${Math.ceil(target)} products are fully complete — finish ${missing} more.`,
        bn: `${Math.floor(value)}/${Math.ceil(target)}টি product সম্পূর্ণ — আরও ${missing}টি সম্পূর্ণ করুন।`,
      };
    }
    case "avgCompletenessPct":
      return {
        en: `Product completeness averages ${pct(value)} (aim for 100%).`,
        bn: `Product completeness গড়ে ${pct(value)} (লক্ষ্য 100%)।`,
      };
    case "avgRating":
      return {
        en: `Average rating is ${number(value)} (target 4.5+).`,
        bn: `গড় রেটিং ${number(value)} (লক্ষ্য 4.5+)।`,
      };
    case "returnRate":
      return {
        en: `Return rate is ${pct(value)} (target ≤3%).`,
        bn: `Return rate ${pct(value)} (লক্ষ্য ≤3%)।`,
      };
    case "refundRate":
      return {
        en: `Refund rate is ${pct(value)} (target ≤3%).`,
        bn: `Refund rate ${pct(value)} (লক্ষ্য ≤3%)।`,
      };
    case "revenueGrowthPct": {
      const signed = value > 0 ? `+${number(value)}` : number(value);
      return {
        en: `Revenue is ${signed}% versus the previous period (target +10%).`,
        bn: `আগের সময়ের তুলনায় revenue ${signed}% (লক্ষ্য +10%)।`,
      };
    }
    case "repeatBuyerRate":
      return {
        en: `${pct(value)} of buyers ordered again (target 20%+).`,
        bn: `${pct(value)} buyer আবার কিনেছেন (লক্ষ্য 20%+)।`,
      };
    case "kycValidWeightPct":
      return {
        en: `Only ${pct(value)} of required KYC document weight is valid.`,
        bn: `প্রয়োজনীয় KYC document weight-এর মাত্র ${pct(value)}% valid।`,
      };
    case "activeDays30":
      return {
        en: `You were active on ${Math.round(value)} of the last 30 days (target 20+).`,
        bn: `গত 30 দিনে ${Math.round(value)} দিন active ছিলেন (লক্ষ্য 20+)।`,
      };
    case "lastLoginDays":
      return {
        en: `Last login was ${number(value)} days ago (target ≤2 days).`,
        bn: `শেষ login ${number(value)} দিন আগে (লক্ষ্য ≤2 দিন)।`,
      };
  }
}

/**
 * Top `max` concrete actions, ranked by the score weight each gap costs.
 * Pure: the caller passes product/document context gathered with the snapshot.
 */
export function buildImprovementChecklist(
  metrics: ScoreMetrics,
  context: ScoreContext,
  checklist: ChecklistContext,
  config: ScoreConfig = DEFAULT_SCORE_CONFIG,
  max = 3,
): ChecklistAction[] {
  const candidates: (ChecklistAction & { order: number })[] = [];
  let order = 0;
  const push = (code: string, message: LocalizedText, impact: number) => {
    if (impact > 0) candidates.push({ code, message, impact, order: order++ });
  };

  for (const group of config.groups) {
    for (const rule of group.metrics) {
      const value = metricValue(metrics, rule.key, context.evaluatedAt);
      const score = metricScore(rule, value);
      if (value === null || score === null) continue;
      const deficit = 100 - score;
      if (deficit < 1) continue;
      const impact = deficit * (group.weight / 100) * (rule.weight / 100);
      push(`METRIC_${rule.key}`, metricActionMessage(rule, value, config), impact);
    }
  }

  const missingImages = checklist.productsMissingImages ?? 0;
  if (missingImages > 0) {
    push(
      "PRODUCTS_MISSING_IMAGES",
      {
        en: `${missingImages} product(s) do not have enough images — add photos to reach the minimum.`,
        bn: `${missingImages}টি product-এ পর্যাপ্ত ছবি নেই — minimum পর্যন্ত ছবি যোগ করুন।`,
      },
      30 + missingImages * 2,
    );
  }

  const missingDescription = checklist.productsMissingDescription ?? 0;
  if (missingDescription > 0) {
    push(
      "PRODUCTS_MISSING_DESCRIPTION",
      {
        en: `${missingDescription} product(s) need a longer description.`,
        bn: `${missingDescription}টি product-এর description আরও বিস্তারিত করুন।`,
      },
      25 + missingDescription * 2,
    );
  }

  for (const doc of checklist.expiringDocuments ?? []) {
    const days = Math.max(0, Math.round(doc.daysLeft));
    const impact = days <= 7 ? 60 : days <= 15 ? 40 : 20;
    push(
      `DOC_EXPIRING_${doc.label}`,
      {
        en: `${doc.label} expires in ${days} day(s) — upload a renewed copy.`,
        bn: `${doc.label} ${days} দিনে expire হবে — নতুন copy upload করুন।`,
      },
      impact,
    );
  }

  if ((metrics.qualifiedProductCount ?? 0) === 0) {
    push(
      "NO_PRODUCTS",
      {
        en: `No approved products yet — publish at least ${config.catalogFlagMinProducts} complete products.`,
        bn: `এখনো approved product নেই — অন্তত ${config.catalogFlagMinProducts}টি সম্পূর্ণ product publish করুন।`,
      },
      50,
    );
  }

  if (context.kycExpiredPastGrace) {
    push(
      "KYC_EXPIRED",
      {
        en: "A required KYC document is past its expiry — listings stay paused until it is renewed.",
        bn: "প্রয়োজনীয় KYC document-এর মেয়াদ ও grace শেষ — renew না হওয়া পর্যন্ত listing paused থাকবে।",
      },
      100,
    );
  } else if (checklist.kycStatus === "MISSING") {
    push(
      "KYC_MISSING",
      {
        en: "Required KYC documents are missing — upload them to stay verified.",
        bn: "প্রয়োজনীয় KYC document নেই — verified থাকতে upload করুন।",
      },
      80,
    );
  } else if (checklist.kycStatus === "EXPIRY_UNKNOWN") {
    push(
      "KYC_EXPIRY_UNKNOWN",
      {
        en: "A required document has no expiry date on file — ask the admin to record it.",
        bn: "একটি প্রয়োজনীয় document-এর expiry তারিখ নেই — admin-কে জানান।",
      },
      45,
    );
  }

  return candidates
    .sort((a, b) => b.impact - a.impact || a.order - b.order)
    .slice(0, Math.max(0, max))
    .map(({ code, message, impact }) => ({ code, message, impact: round1(impact) }));
}
