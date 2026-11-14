-- Vendor Performance Phase 3.5 — verification fixes (2026-11-14).
--
-- ADDITIVE ONLY:
--   · vendor_performance_snapshots.vendorFaultCancelRate (nullable)
--   · at most one isActive row in vendor_performance_config
-- No existing row is rewritten and nothing is backfilled. vendorCancelRate
-- stays NULL until a vendor-initiated cancel endpoint exists.
--
-- Rollback:
--   DROP INDEX IF EXISTS "vendor_performance_config_one_active";
--   ALTER TABLE "vendor_performance_snapshots" DROP COLUMN IF EXISTS "vendorFaultCancelRate";

ALTER TABLE "vendor_performance_snapshots"
  ADD COLUMN IF NOT EXISTS "vendorFaultCancelRate" DOUBLE PRECISION;

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_performance_config_one_active"
  ON "vendor_performance_config" ("isActive")
  WHERE "isActive" = true;
