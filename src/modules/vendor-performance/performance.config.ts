// src/modules/vendor-performance/performance.config.ts
//
// Phase 2 knobs for the nightly snapshot and the KYC sweep. Kept as one
// object so the snapshot's `configVersion` can record exactly which values
// produced a row. (Phase 3 adds the scoring weights on top of this.)

export interface VendorPerformanceConfig {
  /** Trailing window, in Asia/Dhaka calendar days, behind every metric. */
  periodDays: number;
  /** Metrics whose denominator is smaller than this are stored as NULL. */
  minOrderSample: number;
  /** Days after expiresAt before a required document restricts the vendor. */
  kycGraceDays: number;
  /** Days-before-expiry reminders, in the order they are first crossed. */
  expiryNoticeWindows: readonly number[];
  /** Vendors processed per job tick (cursor pagination). */
  batchSize: number;
  /** Qualified product: at least this many images (product + variants). */
  productMinImages: number;
  /** Qualified product: description length in characters. */
  productMinDescriptionChars: number;
}

export const DEFAULT_PERFORMANCE_CONFIG: VendorPerformanceConfig = {
  periodDays: 30,
  minOrderSample: 10,
  kycGraceDays: 7,
  expiryNoticeWindows: [30, 15, 7],
  batchSize: 150,
  productMinImages: 3,
  productMinDescriptionChars: 100,
};

/** Recorded on every snapshot row so a later config change is traceable. */
export const PERFORMANCE_CONFIG_VERSION = "phase2-v1";

/**
 * Phase 3.5 shadow mode. Unless VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS is
 * "1"/"true", the vendor-facing performance endpoint answers 403 and only the
 * admin surface is available.
 */
export function vendorPerformanceVisibleToVendors(): boolean {
  return /^(1|true)$/i.test(
    String(process.env.VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS ?? "").trim(),
  );
}
