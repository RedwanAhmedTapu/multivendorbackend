// tests/vendor-perf-scoring.test.ts
//
// Phase 3: the score engine and checklist are pure functions of
// (metrics, config). These tests lock down the interpolation scales, the
// missing-data renormalisation, the grade/cap/flags rules and the checklist
// ranking — no DB.
//   npx tsx --test tests/vendor-perf-scoring.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SCORE_CONFIG,
  resolveScoreConfig,
  validateScoreConfig,
  type MetricRule,
} from "../src/modules/vendor-performance/scoring.config.ts";
import {
  buildImprovementChecklist,
  computeVendorScore,
  gradeForScore,
  metricScore,
  metricValue,
  type ScoreContext,
  type ScoreMetrics,
} from "../src/modules/vendor-performance/scoring.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-14T06:00:00.000Z");

const context = (overrides: Partial<ScoreContext> = {}): ScoreContext => ({
  evaluatedAt: NOW,
  minimumOrderSample: 10,
  kycExpiredPastGrace: false,
  ...overrides,
});

const metrics = (overrides: Partial<ScoreMetrics> = {}): ScoreMetrics => ({
  orderCount: 50,
  acceptRate: null,
  medianAcceptMinutes: null,
  onTimeDispatchRate: null,
  vendorCancelRate: null,
  vendorFaultCancelRate: null,
  qualifiedProductCount: null,
  avgCompletenessPct: null,
  revenueGrowthPct: null,
  repeatBuyerRate: null,
  avgRating: null,
  returnRate: null,
  refundRate: null,
  kycValidWeightPct: null,
  lastLoginAt: null,
  activeDays30: null,
  ...overrides,
});

/** Every metric at its best possible value. */
const perfectMetrics = (overrides: Partial<ScoreMetrics> = {}): ScoreMetrics =>
  metrics({
    acceptRate: 95,
    medianAcceptMinutes: 30,
    onTimeDispatchRate: 95,
    vendorCancelRate: 1,
    vendorFaultCancelRate: 1,
    qualifiedProductCount: 10,
    avgCompletenessPct: 100,
    avgRating: 4.5,
    returnRate: 3,
    refundRate: 3,
    revenueGrowthPct: 10,
    repeatBuyerRate: 20,
    kycValidWeightPct: 100,
    activeDays30: 20,
    lastLoginAt: new Date(NOW.getTime() - 2 * DAY_MS),
    ...overrides,
  });

const orderRules = DEFAULT_SCORE_CONFIG.groups.find((group) => group.key === "order")!.metrics;
const catalogRules = DEFAULT_SCORE_CONFIG.groups.find((group) => group.key === "catalog")!.metrics;
const acceptRule = orderRules.find((rule) => rule.key === "acceptRate")!;
const medianRule = orderRules.find((rule) => rule.key === "medianAcceptMinutes")!;
const qualifiedRule = catalogRules.find((rule) => rule.key === "qualifiedProductCount")!;

test("linear scale hits 100/0/50 at its boundaries (higher is better)", () => {
  assert.equal(metricScore(acceptRule, 95), 100);
  assert.equal(metricScore(acceptRule, 70), 0);
  assert.equal(metricScore(acceptRule, 82.5), 50);
  assert.equal(metricScore(acceptRule, 120), 100);
  assert.equal(metricScore(acceptRule, null), null);
});

test("linear scale works for lower-is-better metrics", () => {
  assert.equal(metricScore(medianRule, 30), 100);
  assert.equal(metricScore(medianRule, 240), 0);
  assert.equal(metricScore(medianRule, 135), 50);
  assert.equal(metricScore(medianRule, 10), 100);
});

test("cap scale is linear up to the target and then flat at 100", () => {
  assert.equal(metricScore(qualifiedRule, 0), 0);
  assert.equal(metricScore(qualifiedRule, 5), 50);
  assert.equal(metricScore(qualifiedRule, 10), 100);
  assert.equal(metricScore(qualifiedRule, 20), 100);
});

test("identity scale clamps an already-percent metric to 0-100", () => {
  const rule: MetricRule = { key: "avgCompletenessPct", weight: 50, scale: "identity" };
  assert.equal(metricScore(rule, 87.5), 87.5);
  assert.equal(metricScore(rule, 120), 100);
  assert.equal(metricScore(rule, -5), 0);
});

test("last-login recency is derived from the evaluation instant", () => {
  const twoDaysAgo = metrics({ lastLoginAt: new Date(NOW.getTime() - 2 * DAY_MS) });
  assert.equal(metricValue(twoDaysAgo, "lastLoginDays", NOW), 2);
  const twentyDaysAgo = metrics({ lastLoginAt: new Date(NOW.getTime() - 20 * DAY_MS) });
  assert.equal(metricValue(twentyDaysAgo, "lastLoginDays", NOW), 20);
  assert.equal(metricValue(metrics({ lastLoginAt: null }), "lastLoginDays", NOW), null);
});

test("a group renormalises over the metrics that actually have data", () => {
  const result = computeVendorScore(metrics({ acceptRate: 95 }), context());
  assert.equal(result.groupScores.order, 100);
  assert.equal(result.groupScores.catalog, null);
  assert.equal(result.groupScores.compliance, null);
  assert.equal(result.overallScore, 100);
  // acceptRate is 30 × 40 of the 10 000 total metric weight.
  assert.equal(result.coveragePct, 12);
});

test("vendorCancelRate is not a scored metric; the fault rate is", () => {
  // The legacy column being null (or even 0) must not enter the coverage.
  const legacyOnly = computeVendorScore(
    metrics({ acceptRate: 95, vendorCancelRate: 0 }),
    context(),
  );
  assert.equal(legacyOnly.coveragePct, 12);

  const faultRate = computeVendorScore(
    metrics({ acceptRate: 95, vendorFaultCancelRate: 1 }),
    context(),
  );
  assert.equal(faultRate.coveragePct, 15);
  assert.equal(faultRate.groupScores.order, 100);
});

test("overall renormalises over the available groups and reports coverage", () => {
  const result = computeVendorScore(
    metrics({
      acceptRate: 95,
      medianAcceptMinutes: 135,
      onTimeDispatchRate: 82.5,
      vendorFaultCancelRate: 5.5,
      qualifiedProductCount: 5,
      avgCompletenessPct: 100,
    }),
    context(),
  );
  assert.equal(result.groupScores.order, 70);
  assert.equal(result.groupScores.catalog, 75);
  assert.equal(result.coveragePct, 50);
  // (70 × 30 + 75 × 20) / 50
  assert.equal(result.overallScore, 72);
  assert.equal(result.grade, "B");
});

test("grade bands are A ≥85, B ≥70, C ≥50, D below", () => {
  const bands = DEFAULT_SCORE_CONFIG.gradeBands;
  assert.equal(gradeForScore(85, bands), "A");
  assert.equal(gradeForScore(84.9, bands), "B");
  assert.equal(gradeForScore(70, bands), "B");
  assert.equal(gradeForScore(69.9, bands), "C");
  assert.equal(gradeForScore(50, bands), "C");
  assert.equal(gradeForScore(49.9, bands), "D");
});

test("coverage below 40% yields NOT_ENOUGH_DATA even with a computable score", () => {
  const result = computeVendorScore(
    metrics({ qualifiedProductCount: 5, avgCompletenessPct: 100 }),
    context(),
  );
  assert.equal(result.coveragePct, 20);
  assert.equal(result.overallScore, 75);
  assert.equal(result.grade, "NOT_ENOUGH_DATA");
});

test("an order sample below the minimum yields NOT_ENOUGH_DATA", () => {
  const result = computeVendorScore(perfectMetrics({ orderCount: 5 }), context());
  assert.equal(result.overallScore, 100);
  assert.equal(result.coveragePct, 100);
  assert.equal(result.grade, "NOT_ENOUGH_DATA");
});

test("a required document past grace caps the score and forces AT_RISK", () => {
  const result = computeVendorScore(perfectMetrics(), context({ kycExpiredPastGrace: true }));
  assert.equal(result.grade, "AT_RISK");
  assert.equal(result.overallScore, DEFAULT_SCORE_CONFIG.atRiskScoreCap);
  assert.deepEqual(
    result.flags.map((flag) => flag.code),
    ["KYC_EXPIRED_PAST_GRACE"],
  );
});

test("a thin catalog raises CATALOG_INCOMPLETE without capping the score", () => {
  const result = computeVendorScore(perfectMetrics({ qualifiedProductCount: 9 }), context());
  assert.equal(result.grade, "A");
  assert.equal(result.overallScore, 99);
  assert.deepEqual(
    result.flags.map((flag) => flag.code),
    ["CATALOG_INCOMPLETE"],
  );
  assert.equal(result.flags[0].value, 9);
});

test("a fully complete catalog raises no flags", () => {
  const result = computeVendorScore(perfectMetrics(), context());
  assert.deepEqual(result.flags, []);
  assert.equal(result.grade, "A");
  assert.equal(result.overallScore, 100);
});

test("no metrics at all means a null score and NOT_ENOUGH_DATA", () => {
  const result = computeVendorScore(metrics({ orderCount: 3 }), context());
  assert.equal(result.overallScore, null);
  assert.equal(result.coveragePct, 0);
  assert.equal(result.grade, "NOT_ENOUGH_DATA");
  for (const value of Object.values(result.groupScores)) assert.equal(value, null);
});

test("a real zero is data too — it scores 0 instead of becoming null", () => {
  const result = computeVendorScore(
    metrics({
      acceptRate: 0,
      medianAcceptMinutes: 240,
      onTimeDispatchRate: 0,
      vendorFaultCancelRate: 10,
    }),
    context(),
  );
  assert.equal(result.groupScores.order, 0);
  assert.equal(result.overallScore, 0);
  assert.equal(result.coveragePct, 30);
});

test("checklist ranks the costliest gaps first and names them specifically", () => {
  const checklist = buildImprovementChecklist(
    metrics({
      acceptRate: 70,
      medianAcceptMinutes: 240,
      onTimeDispatchRate: 70,
      qualifiedProductCount: 10,
      avgCompletenessPct: 100,
    }),
    context(),
    {
      productsMissingImages: 3,
      expiringDocuments: [{ label: "Trade License", daysLeft: 5 }],
    },
  );
  assert.deepEqual(
    checklist.map((action) => action.code),
    ["DOC_EXPIRING_Trade License", "PRODUCTS_MISSING_IMAGES", "METRIC_acceptRate"],
  );
  assert.match(checklist[0].message.en, /Trade License expires in 5 day/);
  assert.match(checklist[1].message.en, /3 product/);
  assert.match(checklist[2].message.en, /Accept rate is 70%/);
  // Every message is i18n-ready: the Bangla copy differs from the English.
  for (const action of checklist) {
    assert.ok(action.message.bn.length > 0, `${action.code} has a Bangla message`);
    assert.notEqual(action.message.bn, action.message.en);
  }
});

test("checklist quantifies how many products still need to be completed", () => {
  const checklist = buildImprovementChecklist(
    metrics({ qualifiedProductCount: 4, avgCompletenessPct: 100 }),
    context(),
    {},
  );
  assert.equal(checklist.length, 1);
  assert.equal(checklist[0].code, "METRIC_qualifiedProductCount");
  assert.match(checklist[0].message.en, /4 of 10 products/);
  assert.match(checklist[0].message.en, /finish 6 more/);
});

test("checklist surfaces KYC risk above every other action", () => {
  const checklist = buildImprovementChecklist(perfectMetrics(), context({ kycExpiredPastGrace: true }), {});
  assert.equal(checklist[0].code, "KYC_EXPIRED");
});

test("checklist is empty when every metric is at target", () => {
  const checklist = buildImprovementChecklist(perfectMetrics(), context(), {});
  assert.deepEqual(checklist, []);
});

test("a partial stored config keeps the remaining code defaults", () => {
  const config = resolveScoreConfig({ version: "custom-v2", notEnoughDataCoveragePct: 55 });
  assert.equal(config.version, "custom-v2");
  assert.equal(config.notEnoughDataCoveragePct, 55);
  assert.equal(config.atRiskScoreCap, DEFAULT_SCORE_CONFIG.atRiskScoreCap);
  assert.deepEqual(config.groups, DEFAULT_SCORE_CONFIG.groups);
});

test("a custom group replaces the default weight set", () => {
  const config = resolveScoreConfig({
    groups: [
      {
        key: "order",
        label: "Orders",
        weight: 50,
        metrics: [{ key: "acceptRate", weight: 100, scale: "linear", at100: 100, at0: 0 }],
      },
    ],
  });
  assert.equal(config.groups.length, 1);
  assert.equal(config.groups[0].weight, 50);

  const result = computeVendorScore(metrics({ acceptRate: 50 }), context(), config);
  assert.equal(result.groupScores.order, 50);
  assert.equal(result.overallScore, 50);
  assert.equal(result.coveragePct, 100);
  assert.equal(result.grade, "C");
});

test("invalid config entries fall back to the defaults", () => {
  const config = resolveScoreConfig({
    groups: [
      {
        key: "broken",
        weight: 10,
        metrics: [{ key: "notAMetric", weight: 10, scale: "linear", at100: 1, at0: 0 }],
      },
    ],
    gradeBands: [{ grade: "Z", min: 0 }],
    notEnoughDataCoveragePct: "nope",
  });
  assert.deepEqual(config.groups, DEFAULT_SCORE_CONFIG.groups);
  assert.deepEqual(config.gradeBands, DEFAULT_SCORE_CONFIG.gradeBands);
  assert.equal(config.notEnoughDataCoveragePct, DEFAULT_SCORE_CONFIG.notEnoughDataCoveragePct);
  assert.equal(resolveScoreConfig(null), DEFAULT_SCORE_CONFIG);
});

test("validateScoreConfig accepts the shipped default config", () => {
  const result = validateScoreConfig(DEFAULT_SCORE_CONFIG);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.config?.version, DEFAULT_SCORE_CONFIG.version);
});

test("validateScoreConfig rejects group weights that do not sum to 100", () => {
  const result = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    groups: DEFAULT_SCORE_CONFIG.groups.map((group, index) =>
      index === 0 ? { ...group, weight: 25 } : group,
    ),
  });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("group weights must sum to 100")));
});

test("validateScoreConfig rejects metric weights that do not sum to 100", () => {
  const result = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    groups: [
      {
        key: "order",
        label: "Order",
        weight: 100,
        metrics: [
          { key: "acceptRate", weight: 60, scale: "linear", at100: 95, at0: 70 },
          { key: "onTimeDispatchRate", weight: 30, scale: "linear", at100: 95, at0: 70 },
        ],
      },
    ],
  });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("metric weights must sum to 100")));
});

test("validateScoreConfig rejects equal or missing linear thresholds", () => {
  const equal = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    groups: [
      {
        key: "order",
        label: "Order",
        weight: 100,
        metrics: [{ key: "acceptRate", weight: 100, scale: "linear", at100: 95, at0: 95 }],
      },
    ],
  });
  assert.equal(equal.valid, false);
  assert.ok(equal.errors.some((error) => error.includes("at100 and at0 must differ")));

  const missing = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    groups: [
      {
        key: "order",
        label: "Order",
        weight: 100,
        metrics: [{ key: "acceptRate", weight: 100, scale: "linear", at100: 95 }],
      },
    ],
  });
  assert.equal(missing.valid, false);
  assert.ok(missing.errors.some((error) => error.includes("needs numeric at100 and at0")));
});

test("validateScoreConfig rejects unknown metrics, duplicate keys and non-descending bands", () => {
  const unknownMetric = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    groups: [
      {
        key: "order",
        label: "Order",
        weight: 100,
        metrics: [
          { key: "acceptRate", weight: 50, scale: "linear", at100: 95, at0: 70 },
          { key: "acceptRate", weight: 50, scale: "linear", at100: 95, at0: 70 },
        ],
      },
    ],
  });
  assert.equal(unknownMetric.valid, false);
  assert.ok(unknownMetric.errors.some((error) => error.includes("duplicate metric")));

  const badBands = validateScoreConfig({
    ...DEFAULT_SCORE_CONFIG,
    gradeBands: [
      { grade: "A", min: 50 },
      { grade: "B", min: 85 },
    ],
  });
  assert.equal(badBands.valid, false);
  assert.ok(badBands.errors.some((error) => error.includes("descending")));
  assert.ok(badBands.errors.some((error) => error.includes("starting at 0")));
});

test("validateScoreConfig requires a version", () => {
  const result = validateScoreConfig({ ...DEFAULT_SCORE_CONFIG, version: "  " });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("version is required")));
});
