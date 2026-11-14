// src/modules/vendor-performance/metrics.ts
//
// Phase 2: pure metric primitives shared by the nightly snapshot. Every
// function is DB-free; the snapshot service only supplies numbers and dates.
//
// Convention: "*Rate" and "*Pct" values are PERCENTAGES (0-100), not
// fractions, so the Phase 3 thresholds ("95%+ = 100 points") read directly.

import { DHAKA_OFFSET_MS } from "./dispatch-sla.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** "YYYY-MM-DD" for the Asia/Dhaka calendar day containing `date`. */
export function dhakaDayKey(date: Date): string {
  return new Date(date.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

/** The UTC instant of 00:00 Asia/Dhaka on the day containing `date`. */
export function dhakaDayStart(date: Date): Date {
  const shifted = new Date(date.getTime() + DHAKA_OFFSET_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - DHAKA_OFFSET_MS);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

export interface PeriodWindow {
  /** Current window: [start, end). */
  start: Date;
  end: Date;
  /** Equal-length window immediately before `start`. */
  previousStart: Date;
  previousEnd: Date;
  /** The instant of 00:00 Asia/Dhaka today (for time math). */
  day: Date;
  /** The snapshot's DATE column value: the Dhaka date at UTC midnight. */
  dayDate: Date;
  dayKey: string;
}

/**
 * The trailing `periodDays` Dhaka calendar days ending today, inclusive.
 * `previous*` covers the same number of days immediately before it.
 */
export function periodWindow(now: Date, periodDays: number): PeriodWindow {
  const dayKey = dhakaDayKey(now);
  const day = dhakaDayStart(now);
  const start = addDays(day, -(periodDays - 1));
  return {
    start,
    end: now,
    previousStart: addDays(start, -periodDays),
    previousEnd: start,
    day,
    // @db.Date stores the UTC date, so use the Dhaka calendar date at 00:00Z
    // (dayStart would land on the previous UTC date for a UTC+6 timezone).
    dayDate: new Date(`${dayKey}T00:00:00.000Z`),
    dayKey,
  };
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function average(values: readonly number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** n / d as a 0-100 percentage; null when there is no denominator. */
export function ratePct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return (numerator / denominator) * 100;
}

/** Growth vs the previous period, as a percentage; null when prev is 0/absent. */
export function growthPct(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

/** Distinct Dhaka day keys, e.g. activeDays30. */
export function distinctDayCount(dayKeys: readonly string[]): number {
  return new Set(dayKeys).size;
}

/** Fraction (0-1) of samples shipped at or before the promise. */
export function onTimeFraction(
  samples: readonly { shippedAt: Date; promisedAt: Date }[],
): number | null {
  if (!samples.length) return null;
  const onTime = samples.filter((s) => s.shippedAt.getTime() <= s.promisedAt.getTime()).length;
  return onTime / samples.length;
}

/** Average (shippedAt - promisedAt) in hours; negative = early. */
export function averageDelayHours(
  samples: readonly { shippedAt: Date; promisedAt: Date }[],
): number | null {
  if (!samples.length) return null;
  const total = samples.reduce(
    (sum, s) => sum + (s.shippedAt.getTime() - s.promisedAt.getTime()),
    0,
  );
  return total / samples.length / HOUR_MS;
}

/** Null out a value whose denominator is below the configured minimum sample. */
export function nullIfBelowSample(
  value: number | null,
  sample: number,
  minSample: number,
): number | null {
  return sample >= minSample ? value : null;
}
