// src/modules/try-on/try-on.periods.ts
//
// Credit period keys. Monthly pools bucket by calendar month in Asia/Dhaka
// (UTC+6, no DST) — same convention as subscription usagePeriodKey
// ("YYYY-MM"), lifetime pools use "ALL". Pure functions, no DB.

const DHAKA_OFFSET_MS = 6 * 3_600_000;

/** "YYYY-MM" for the Dhaka calendar month containing `now`; "ALL" for lifetime pools. */
export function tryOnPeriodKey(monthly: boolean, now: Date = new Date()): string {
  if (!monthly) return "ALL";
  const dhaka = new Date(now.getTime() + DHAKA_OFFSET_MS);
  return `${dhaka.getUTCFullYear()}-${String(dhaka.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** UTC instant range [start, end) covering one Dhaka "YYYY-MM" period. */
export function tryOnPeriodRange(periodKey: string): { start: Date; end: Date } | null {
  if (periodKey === "ALL") return null;
  const [y, m] = periodKey.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  // Dhaka midnight of the 1st = UTC 18:00 of the previous month's last day.
  const start = new Date(Date.UTC(y, m - 1, 1) - DHAKA_OFFSET_MS);
  const end = new Date(Date.UTC(y, m, 1) - DHAKA_OFFSET_MS);
  return { start, end };
}

/** Which pools reset monthly (everything else is lifetime "ALL"). */
export const MONTHLY_POOLS = new Set(["USER_FREE", "PLAN"]);
export function isMonthlyPool(pool: string): boolean {
  return MONTHLY_POOLS.has(pool);
}
