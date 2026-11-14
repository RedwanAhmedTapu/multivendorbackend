// src/modules/vendor-performance/dispatch-sla.ts
//
// Dispatch SLA math is a pure function so it can be unit-tested without a DB
// and reused by the snapshot job later. "Business days" are evaluated in the
// vendor's timezone (Asia/Dhaka, a fixed UTC+6 offset — no DST), and only the
// configured weekend days are skipped (Friday by default).
//
// Existing orders are not backfilled: promisedDispatchAt is stamped at order
// creation, so older rows keep whatever value they already had.

/** Asia/Dhaka is UTC+6 all year (Bangladesh has no DST). */
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 0 = Sunday … 6 = Saturday. Friday is the platform's weekend day. */
export const WEEKEND_DAYS: readonly number[] = [5];

/** Day of week (0=Sunday) of an instant as seen in Asia/Dhaka. */
export function dhakaWeekday(date: Date): number {
  return new Date(date.getTime() + DHAKA_OFFSET_MS).getUTCDay();
}

/** Advance by `days` business days (skipping `weekendDays`), preserving the time of day. */
export function addBusinessDays(
  start: Date,
  days: number,
  weekendDays: readonly number[] = WEEKEND_DAYS,
): Date {
  const total = Math.max(0, Math.floor(days));
  let result = new Date(start.getTime());
  let added = 0;
  while (added < total) {
    result = new Date(result.getTime() + DAY_MS);
    if (!weekendDays.includes(dhakaWeekday(result))) added += 1;
  }
  return result;
}

/**
 * The instant by which the vendor is expected to hand the parcel to the
 * courier: order creation + handlingDays business days.
 */
export function promisedDispatchAt(
  createdAt: Date,
  handlingDays: number,
  weekendDays: readonly number[] = WEEKEND_DAYS,
): Date {
  return addBusinessDays(createdAt, handlingDays, weekendDays);
}
