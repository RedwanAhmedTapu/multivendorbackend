-- Vendor Performance Phase 3 — score service (2026-11-14).
--
-- ADDITIVE ONLY:
--   · vendor_performance_snapshots.checklist (nullable JSONB) — top actions
--   · new table vendor_performance_config (versioned JSON, one active row)
-- No existing row is rewritten and nothing is backfilled. When the table is
-- empty the score service uses the code defaults (scoring.config.ts).
--
-- Rollback:
--   DROP TABLE IF EXISTS "vendor_performance_config";
--   ALTER TABLE "vendor_performance_snapshots" DROP COLUMN IF EXISTS "checklist";

ALTER TABLE "vendor_performance_snapshots" ADD COLUMN IF NOT EXISTS "checklist" JSONB;

CREATE TABLE IF NOT EXISTS "vendor_performance_config" (
  "id" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT false,
  "config" JSONB NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vendor_performance_config_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_performance_config_version_key"
  ON "vendor_performance_config"("version");

CREATE INDEX IF NOT EXISTS "vendor_performance_config_isActive_idx"
  ON "vendor_performance_config"("isActive");

-- Exactly one active configuration row.
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_performance_config_single_active_idx"
  ON "vendor_performance_config"("isActive") WHERE "isActive" = true;
