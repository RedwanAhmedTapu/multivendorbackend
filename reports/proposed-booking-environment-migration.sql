-- ============================================================================
-- PROPOSED booking-environment migration — NOT APPLIED
-- ============================================================================
-- The design + code plan is in reports/proposed-booking-environment.md.
-- Do not run this until that plan is approved.
--
-- Why there is no DDL here
-- ------------------------
-- The proposal reuses two tables that already exist:
--   * platform_settings  (model PlatformSettings: id, key UNIQUE, value, note,
--                         updatedAt)  -> stores courier.booking_environment
--   * audit_logs         (model AuditLog: action, entity, entityId, oldData,
--                         newData, userId, createdAt)  -> every change
-- No new table or column is needed, so this is additive data only.
--
-- The row is optional. The application treats a missing, empty, unreadable or
-- invalid value as SANDBOX (fail safe). Seeding it makes the default explicit
-- and visible in the admin UI / DB.
--
-- Read precedence once the code change ships (highest first):
--   1. COURIER_BOOKING_ENV=sandbox (case-insensitive) -> SANDBOX, always;
--      the DB row cannot override this back to PRODUCTION;
--   2. platform_settings['courier.booking_environment']='PRODUCTION' -> PRODUCTION;
--   3. anything else (no row, bad value, read error) -> SANDBOX.
--
-- Execution target: DATABASE_URL (Supabase pooler) / DIRECT_URL are Supabase.
-- Running this statement is therefore a SUPABASE WRITE — one row in
-- platform_settings. It is idempotent (ON CONFLICT DO NOTHING) and reversible
-- with the DELETE below, but it still needs explicit approval before execution.
-- Current state (checked read-only 2026-11-21): the row is ABSENT;
-- platform_settings holds 6 unrelated rows.
--
-- IMPORTANT — value risk on deploy
-- --------------------------------
-- Today COURIER_BOOKING_ENV unset means PRODUCTION. If you deploy the code
-- change first, live bookings move to SANDBOX until an admin flips the setting.
-- Decide with the owner:
--   (a) seed 'SANDBOX'  -> matches the requested default, but flips live
--                          booking to sandbox at deploy;
--   (b) seed 'PRODUCTION' -> preserves today's live behaviour, then the admin
--                          changes it deliberately from the UI;
--   (c) do not seed, and default the reader to the current effective value for
--       one release, then switch the default to SANDBOX.
-- ============================================================================

-- Optional, idempotent seed (option (a) shown; change 'SANDBOX' to 'PRODUCTION'
-- for option (b)). Prisma generates the id client-side, so the SQL supplies one.
INSERT INTO "platform_settings" ("id", "key", "value", "note", "updatedAt")
VALUES (
  'courier_booking_env_default',
  'courier.booking_environment',
  'SANDBOX',
  'Vendor order booking environment. Read at request time. Change only from the Courier admin UI.',
  now()
)
ON CONFLICT ("key") DO NOTHING;

-- Rollback (data only):
-- DELETE FROM "platform_settings" WHERE "key" = 'courier.booking_environment';
