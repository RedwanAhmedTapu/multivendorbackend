// src/modules/vendor-performance/snapshot.ts
//
// Phase 2: pure assembly of one snapshot row from raw counts. The service
// collects; this module decides what is a real value and what must be NULL.
//
// Missing-data rule: a metric whose sample is below `minOrderSample`, or that
// has no data at all, is NULL — never a fabricated 0. orderCount is the only
// always-present count.

import { productCompleteness, type ProductQualityInput } from "./catalog-quality.ts";
import {
  average,
  averageDelayHours,
  distinctDayCount,
  growthPct,
  median,
  nullIfBelowSample,
  onTimeFraction,
  ratePct,
} from "./metrics.ts";
import type { VendorPerformanceConfig } from "./performance.config.ts";

export interface RawVendorMetrics {
  received: number;
  accepted: number;
  /** Cancelled by the customer before the vendor ever accepted. */
  cancelledBeforeAccept: number;
  acceptMinutes: number[];
  /** Only rows with both shippedAt and promisedDispatchAt. */
  dispatch: { shippedAt: Date; promisedAt: Date }[];
  vendorFaultCancelled: number;
  returnCount: number;
  delivered: number;
  refundCount: number;
  products: ProductQualityInput[];
  /** null when nothing was delivered; 0 is a real value otherwise. */
  grossRevenue: number | null;
  previousGrossRevenue: number | null;
  previousDelivered: number;
  /** One entry per delivered order (repeat buyers are counted from these). */
  orderBuyerIds: string[];
  ratings: number[];
  kycValidWeightPct: number | null;
  kycStatus: string | null;
  lastLoginAt: Date | null;
  /** Dhaka day keys of successful logins in the last 30 days. */
  loginDayKeys: string[];
}

export interface SnapshotMetrics {
  orderCount: number;
  acceptRate: number | null;
  medianAcceptMinutes: number | null;
  onTimeDispatchRate: number | null;
  avgDispatchDelayHours: number | null;
  vendorCancelRate: number | null;
  vendorFaultCancelRate: number | null;
  qualifiedProductCount: number | null;
  avgCompletenessPct: number | null;
  grossRevenue: number | null;
  revenueGrowthPct: number | null;
  repeatBuyerRate: number | null;
  avgRating: number | null;
  returnRate: number | null;
  refundRate: number | null;
  kycValidWeightPct: number | null;
  kycStatus: string | null;
  lastLoginAt: Date | null;
  activeDays30: number | null;
  sampleSizes: Record<string, number>;
}

export function assembleSnapshotMetrics(
  raw: RawVendorMetrics,
  config: VendorPerformanceConfig,
): SnapshotMetrics {
  const min = config.minOrderSample;

  const acceptDenominator = Math.max(0, raw.received - raw.cancelledBeforeAccept);
  const acceptRate = nullIfBelowSample(
    ratePct(raw.accepted, acceptDenominator),
    acceptDenominator,
    min,
  );

  const medianAcceptMinutes = nullIfBelowSample(median(raw.acceptMinutes), raw.acceptMinutes.length, min);

  const dispatchFraction = onTimeFraction(raw.dispatch);
  const onTimeDispatchRate = nullIfBelowSample(
    dispatchFraction === null ? null : dispatchFraction * 100,
    raw.dispatch.length,
    min,
  );
  const avgDispatchDelayHours = nullIfBelowSample(
    averageDelayHours(raw.dispatch),
    raw.dispatch.length,
    min,
  );

  // No vendor-initiated cancel endpoint exists yet, so cancelledByType !==
  // "VENDOR" is never written. Keep the rate NULL instead of reporting 0%.
  const vendorCancelRate: number | null = null;
  // Admin cancellations categorised VENDOR_UNABLE / OUT_OF_STOCK are the only
  // vendor-fault signal available today.
  const vendorFaultCancelRate = nullIfBelowSample(
    ratePct(raw.vendorFaultCancelled, raw.received),
    raw.received,
    min,
  );
  const returnRate = nullIfBelowSample(
    ratePct(raw.returnCount, raw.delivered),
    raw.delivered,
    min,
  );
  const refundRate = nullIfBelowSample(
    ratePct(raw.refundCount, raw.delivered),
    raw.delivered,
    min,
  );

  const buyerCounts = new Map<string, number>();
  for (const buyerId of raw.orderBuyerIds) {
    buyerCounts.set(buyerId, (buyerCounts.get(buyerId) ?? 0) + 1);
  }
  const repeatedBuyers = [...buyerCounts.values()].filter((n) => n > 1).length;
  const repeatBuyerRate = nullIfBelowSample(
    ratePct(repeatedBuyers, buyerCounts.size),
    buyerCounts.size,
    min,
  );

  const quality = raw.products.map((product) => productCompleteness(product, config));
  const qualifiedProductCount = raw.products.length
    ? quality.filter((q) => q.qualified).length
    : null;
  const avgCompletenessPct = raw.products.length
    ? average(quality.map((q) => q.completenessScore))
    : null;

  const grossRevenue = raw.delivered > 0 ? (raw.grossRevenue ?? 0) : null;
  const revenueGrowthPct =
    raw.delivered >= min &&
    raw.previousDelivered >= min &&
    raw.previousGrossRevenue !== null
      ? growthPct(raw.grossRevenue ?? 0, raw.previousGrossRevenue)
      : null;

  return {
    orderCount: raw.received,
    acceptRate,
    medianAcceptMinutes,
    onTimeDispatchRate,
    avgDispatchDelayHours,
    vendorCancelRate,
    vendorFaultCancelRate,
    qualifiedProductCount,
    avgCompletenessPct,
    grossRevenue,
    revenueGrowthPct,
    repeatBuyerRate,
    avgRating: nullIfBelowSample(average(raw.ratings), raw.ratings.length, min),
    returnRate,
    refundRate,
    kycValidWeightPct: raw.kycValidWeightPct,
    kycStatus: raw.kycStatus,
    lastLoginAt: raw.lastLoginAt,
    activeDays30: raw.loginDayKeys.length ? distinctDayCount(raw.loginDayKeys) : null,
    sampleSizes: {
      received: raw.received,
      accepted: raw.accepted,
      cancelledBeforeAccept: raw.cancelledBeforeAccept,
      acceptDenominator,
      acceptMinutes: raw.acceptMinutes.length,
      dispatchComparable: raw.dispatch.length,
      delivered: raw.delivered,
      vendorFaultCancels: raw.vendorFaultCancelled,
      returns: raw.returnCount,
      refunds: raw.refundCount,
      products: raw.products.length,
      reviews: raw.ratings.length,
      buyers: buyerCounts.size,
      loginDays: raw.loginDayKeys.length,
    },
  };
}
