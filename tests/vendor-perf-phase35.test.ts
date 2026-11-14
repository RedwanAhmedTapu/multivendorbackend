// tests/vendor-perf-phase35.test.ts
//
// Phase 3.5 pure helpers (no DB):
//   • coverageHistogram / averageGroupScores for threshold tuning
//   • planDocumentExpiry rules for the admin set-expiry action
//   • normalizeChecklist for the bilingual (en/bn) message format
//   npx tsx --test tests/vendor-perf-phase35.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { averageGroupScores, coverageHistogram } from "../src/modules/vendor-performance/distribution.ts";
import { planDocumentExpiry } from "../src/modules/vendor-performance/expiry.ts";
import { normalizeChecklist } from "../src/modules/vendor-performance/performance.read.service.ts";
import { vendorPerformanceVisibleToVendors } from "../src/modules/vendor-performance/performance.config.ts";

const NOW = new Date("2026-11-14T06:00:00.000Z");

test("coverage histogram buckets 0-100 and keeps unknown coverage separate", () => {
  const histogram = coverageHistogram([
    { coveragePct: 0, groupScores: null },
    { coveragePct: 12, groupScores: null },
    { coveragePct: 58, groupScores: null },
    { coveragePct: 100, groupScores: null },
    { coveragePct: null, groupScores: null },
  ]);

  assert.equal(histogram.unknown, 1);
  assert.deepEqual(
    histogram.buckets.map((bucket) => bucket.count),
    [2, 0, 1, 0, 1],
  );
  assert.deepEqual(histogram.buckets[0], { min: 0, max: 20, count: 2 });
  assert.deepEqual(histogram.buckets[4], { min: 80, max: 100, count: 1 });
});

test("coverage histogram of no rows is empty", () => {
  const histogram = coverageHistogram([]);
  assert.equal(histogram.unknown, 0);
  assert.equal(histogram.buckets.reduce((sum, bucket) => sum + bucket.count, 0), 0);
});

test("group score averages ignore nulls and report the sample size", () => {
  const averages = averageGroupScores([
    { coveragePct: 100, groupScores: { order: 90, catalog: 80 } },
    { coveragePct: 100, groupScores: { order: 70, catalog: null } },
    { coveragePct: 100, groupScores: null },
  ]);

  assert.deepEqual(averages.order, { average: 80, sampleSize: 2 });
  assert.deepEqual(averages.catalog, { average: 80, sampleSize: 1 });
});

test("planDocumentExpiry rejects non-expiring types and missing dates", () => {
  assert.throws(
    () => planDocumentExpiry({ type: "PAN_CARD", status: "APPROVED", expiresAt: null }, "2027-01-01", NOW),
    (error: any) => error.statusCode === 422,
  );
  assert.throws(
    () => planDocumentExpiry({ type: "TRADE_LICENSE", status: "APPROVED", expiresAt: null }, null, NOW),
    (error: any) => error.statusCode === 400,
  );
});

test("planDocumentExpiry revives an EXPIRY_UNKNOWN doc with a future date", () => {
  const plan = planDocumentExpiry(
    { type: "TRADE_LICENSE", status: "EXPIRY_UNKNOWN", expiresAt: null },
    "2027-01-01T00:00:00.000Z",
    NOW,
  );
  assert.equal(plan.changed, true);
  assert.equal(plan.revived, true);
  assert.equal(plan.status, "APPROVED");
});

test("planDocumentExpiry never approves a past date", () => {
  const plan = planDocumentExpiry(
    { type: "TRADE_LICENSE", status: "EXPIRY_UNKNOWN", expiresAt: null },
    "2025-01-01T00:00:00.000Z",
    NOW,
  );
  assert.equal(plan.revived, false);
  assert.equal(plan.status, "EXPIRY_UNKNOWN");
});

test("planDocumentExpiry is idempotent when the stored date matches", () => {
  const plan = planDocumentExpiry(
    {
      type: "TRADE_LICENSE",
      status: "APPROVED",
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    },
    "2027-01-01T00:00:00.000Z",
    NOW,
  );
  assert.equal(plan.changed, false);
});

test("normalizeChecklist handles new en/bn rows and legacy string rows", () => {
  const actions = normalizeChecklist([
    { code: "A", impact: 12, message: { en: "Fix A", bn: "ঠিক করুন A" } },
    { code: "B", impact: 5, message: "Legacy text" },
  ]);

  assert.deepEqual(actions, [
    { code: "A", impact: 12, message: { en: "Fix A", bn: "ঠিক করুন A" } },
    { code: "B", impact: 5, message: { en: "Legacy text", bn: "Legacy text" } },
  ]);
  assert.equal(normalizeChecklist(null), null);
});

test("vendor visibility is off unless the shadow-mode flag is set", () => {
  const previous = process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS;
  try {
    delete process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS;
    assert.equal(vendorPerformanceVisibleToVendors(), false);
    process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS = "0";
    assert.equal(vendorPerformanceVisibleToVendors(), false);
    process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS = "true";
    assert.equal(vendorPerformanceVisibleToVendors(), true);
  } finally {
    if (previous === undefined) delete process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS;
    else process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS = previous;
  }
});
