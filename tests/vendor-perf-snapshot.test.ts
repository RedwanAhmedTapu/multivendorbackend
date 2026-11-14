// tests/vendor-perf-snapshot.test.ts
//
// Phase 2: the missing-data rule for a snapshot row. Below the minimum sample
// (or with no data at all) every metric is NULL — never a fabricated 0.
//   npx tsx --test tests/vendor-perf-snapshot.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PERFORMANCE_CONFIG } from "../src/modules/vendor-performance/performance.config.ts";
import { assembleSnapshotMetrics, type RawVendorMetrics } from "../src/modules/vendor-performance/snapshot.ts";
import type { ProductQualityInput } from "../src/modules/vendor-performance/catalog-quality.ts";

const config = DEFAULT_PERFORMANCE_CONFIG;

const perfectProduct: ProductQualityInput = {
  isActive: true,
  isDeleted: false,
  imageCount: 3,
  description: "x".repeat(100),
  hasPositivePrice: true,
  hasStock: true,
  hasCategory: true,
};

const emptyRaw: RawVendorMetrics = {
  received: 0,
  accepted: 0,
  cancelledBeforeAccept: 0,
  acceptMinutes: [],
  dispatch: [],
  vendorFaultCancelled: 0,
  returnCount: 0,
  delivered: 0,
  refundCount: 0,
  products: [],
  grossRevenue: null,
  previousGrossRevenue: null,
  previousDelivered: 0,
  orderBuyerIds: [],
  ratings: [],
  kycValidWeightPct: null,
  kycStatus: null,
  lastLoginAt: null,
  loginDayKeys: [],
};

function richRaw(): RawVendorMetrics {
  const dispatch = Array.from({ length: 10 }, (_, index) => ({
    shippedAt: new Date(Date.UTC(2026, 10, 1, 12 + index)),
    promisedAt: new Date(Date.UTC(2026, 10, 1, 12 + index)),
  }));
  // last sample is 24h late
  dispatch[9].shippedAt = new Date(dispatch[9].promisedAt.getTime() + 24 * 60 * 60 * 1000);

  return {
    received: 12,
    accepted: 9,
    cancelledBeforeAccept: 2,
    acceptMinutes: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
    dispatch,
    vendorFaultCancelled: 1,
    returnCount: 1,
    delivered: 12,
    refundCount: 2,
    products: [perfectProduct, { ...perfectProduct, imageCount: 0 }],
    grossRevenue: 1000,
    previousGrossRevenue: 800,
    previousDelivered: 12,
    orderBuyerIds: [
      "u1",
      "u1",
      "u2",
      "u3",
      "u4",
      "u5",
      "u6",
      "u7",
      "u8",
      "u9",
      "u10",
      "u11",
    ],
    ratings: [5, 5, 5, 5, 5, 4, 4, 4, 4, 4],
    kycValidWeightPct: 87.5,
    kycStatus: "EXPIRING_SOON",
    lastLoginAt: new Date("2026-11-13T09:00:00Z"),
    loginDayKeys: ["2026-11-01", "2026-11-02", "2026-11-02", "2026-11-03"],
  };
}

test("no data: orderCount is the only non-null metric", () => {
  const row = assembleSnapshotMetrics(emptyRaw, config);
  assert.equal(row.orderCount, 0);
  for (const key of [
    "acceptRate",
    "medianAcceptMinutes",
    "onTimeDispatchRate",
    "avgDispatchDelayHours",
    "vendorCancelRate",
    "vendorFaultCancelRate",
    "qualifiedProductCount",
    "avgCompletenessPct",
    "grossRevenue",
    "revenueGrowthPct",
    "repeatBuyerRate",
    "avgRating",
    "returnRate",
    "refundRate",
    "activeDays30",
  ] as const) {
    assert.equal(row[key], null, `${key} must be null without data`);
  }
  assert.equal(row.sampleSizes.received, 0);
});

test("full sample: every metric is computed", () => {
  const row = assembleSnapshotMetrics(richRaw(), config);

  assert.equal(row.acceptRate, 90); // 9 / (12 - 2)
  assert.equal(row.medianAcceptMinutes, 14.5);
  assert.equal(row.onTimeDispatchRate, 90); // 9 of 10 on time
  assert.equal(row.avgDispatchDelayHours, 2.4);
  // No vendor-initiated cancel endpoint exists, so this stays NULL even with
  // a full sample — the admin-category metric below is the only real signal.
  assert.equal(row.vendorCancelRate, null);
  assert.equal(row.vendorFaultCancelRate, (1 / 12) * 100);
  assert.equal(row.returnRate, (1 / 12) * 100);
  assert.equal(row.refundRate, (2 / 12) * 100);
  assert.equal(row.repeatBuyerRate, (1 / 11) * 100); // u1 ordered twice
  assert.equal(row.avgRating, 4.5);
  assert.equal(row.grossRevenue, 1000);
  assert.equal(row.revenueGrowthPct, 25);
  assert.equal(row.qualifiedProductCount, 1);
  assert.equal(row.avgCompletenessPct, 85); // (100 + 70) / 2
  assert.equal(row.kycValidWeightPct, 87.5);
  assert.equal(row.kycStatus, "EXPIRING_SOON");
  assert.equal(row.activeDays30, 3);
  assert.equal(row.sampleSizes.acceptDenominator, 10);
  assert.equal(row.sampleSizes.dispatchComparable, 10);
  assert.equal(row.sampleSizes.buyers, 11);
});

test("below the minimum sample every sample-based metric is null", () => {
  const raw: RawVendorMetrics = {
    ...richRaw(),
    received: 5,
    accepted: 4,
    cancelledBeforeAccept: 0,
    acceptMinutes: [1, 2, 3],
    dispatch: richRaw().dispatch.slice(0, 3),
    delivered: 5,
    refundCount: 1,
    returnCount: 1,
    orderBuyerIds: ["u1", "u2"],
    ratings: [5, 4],
    previousDelivered: 5,
    loginDayKeys: ["2026-11-01"],
  };
  const row = assembleSnapshotMetrics(raw, config);

  assert.equal(row.orderCount, 5);
  assert.equal(row.acceptRate, null);
  assert.equal(row.medianAcceptMinutes, null);
  assert.equal(row.onTimeDispatchRate, null);
  assert.equal(row.avgDispatchDelayHours, null);
  assert.equal(row.vendorCancelRate, null);
  assert.equal(row.vendorFaultCancelRate, null);
  assert.equal(row.returnRate, null);
  assert.equal(row.refundRate, null);
  assert.equal(row.repeatBuyerRate, null);
  assert.equal(row.avgRating, null);
  assert.equal(row.revenueGrowthPct, null);
  // Catalog and activity do not use the order sample.
  assert.equal(row.qualifiedProductCount, 1);
  assert.equal(row.activeDays30, 1);
});

test("revenue growth needs both periods at the minimum sample", () => {
  const raw = { ...richRaw(), previousDelivered: 9, previousGrossRevenue: 800 };
  assert.equal(assembleSnapshotMetrics(raw, config).revenueGrowthPct, null);
});

test("gross revenue is null with nothing delivered but zero is real otherwise", () => {
  const nothingDelivered = assembleSnapshotMetrics({ ...richRaw(), delivered: 0, grossRevenue: 0 }, config);
  assert.equal(nothingDelivered.grossRevenue, null);

  const zeroValueDelivered = assembleSnapshotMetrics(
    { ...richRaw(), delivered: 10, grossRevenue: 0 },
    config,
  );
  assert.equal(zeroValueDelivered.grossRevenue, 0);
});

test("vendorCancelRate is null for a vendor with no vendor-cancel path", () => {
  // cancelledByType = "VENDOR" is never written today; a full sample must not
  // turn that absence into a fabricated 0%.
  const row = assembleSnapshotMetrics(
    { ...richRaw(), vendorFaultCancelled: 1, received: 40 },
    config,
  );
  assert.equal(row.vendorCancelRate, null);
});

test("vendorFaultCancelRate is a real 0% when the sample is met", () => {
  const row = assembleSnapshotMetrics({ ...richRaw(), vendorFaultCancelled: 0 }, config);
  assert.equal(row.orderCount >= config.minOrderSample, true);
  assert.equal(row.vendorFaultCancelRate, 0);
});

test("vendorFaultCancelRate is null while the sample is short", () => {
  const row = assembleSnapshotMetrics(
    { ...richRaw(), received: 5, vendorFaultCancelled: 2 },
    config,
  );
  assert.equal(row.vendorFaultCancelRate, null);
  assert.equal(row.sampleSizes.vendorFaultCancels, 2);
});
