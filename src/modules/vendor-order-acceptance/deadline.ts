// src/modules/vendor-order-acceptance/deadline.ts
//
// P1-1: acceptance deadline resolution. Contract (approved spec §4): the
// caller resolves the deadline ONCE per mutation and reuses that exact Date
// for the row write AND the acceptance event — batches can never diverge.
// The setting lives in platformSettings ("vendor_order_acceptance_hours"),
// default 24 clock-hours; immutable per attempt (REINSTATE starts a new one).

import { prismaDirect } from "../../config/prisma.ts";

export const ACCEPTANCE_HOURS_SETTING_KEY = "vendor_order_acceptance_hours";
export const REMINDER_COOLDOWN_SETTING_KEY = "vendor_order_acceptance_reminder_cooldown_minutes";
export const DEFAULT_ACCEPTANCE_HOURS = 24;
export const DEFAULT_REMINDER_COOLDOWN_MINUTES = 60;

export async function resolveAcceptanceHours(db: any = prismaDirect): Promise<number> {
  try {
    const row = await db.platformSettings.findUnique({ where: { key: ACCEPTANCE_HOURS_SETTING_KEY } });
    const parsed = parseInt(String(row?.value ?? ""), 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_ACCEPTANCE_HOURS;
  } catch {
    // Pre-migration deploys / stubbed tx clients: fall back to the default
    // rather than blocking order creation on a missing settings row/table.
    return DEFAULT_ACCEPTANCE_HOURS;
  }
}

/** Resolve once per call — reuse the returned Date for row + event writes. */
export async function resolveAcceptanceDeadline(db: any = prismaDirect): Promise<Date> {
  const hours = await resolveAcceptanceHours(db);
  return new Date(Date.now() + hours * 3600_000);
}

/**
 * Manual-reminder cooldown (minutes). One REMINDER_MANUAL event per leg per
 * window — automatic REMINDER_60M/REMINDER_15M events are unaffected.
 */
export async function resolveReminderCooldownMinutes(db: any = prismaDirect): Promise<number> {
  try {
    const row = await db.platformSettings.findUnique({ where: { key: REMINDER_COOLDOWN_SETTING_KEY } });
    const parsed = parseInt(String(row?.value ?? ""), 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_REMINDER_COOLDOWN_MINUTES;
  } catch {
    return DEFAULT_REMINDER_COOLDOWN_MINUTES;
  }
}
