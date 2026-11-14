-- Vendor Performance Phase 2 — snapshots, KYC sweep, catalog score (2026-11-14).
--
-- ADDITIVE ONLY:
--   · two new tables (vendor_performance_snapshots, vendor_kyc_notices)
--   · Vendor.kycRestrictedAt (nullable) — reversible listing-pause flag
--   · Product.completenessScore (nullable) — nightly job output
--   · DocumentVerificationStatus.EXPIRY_UNKNOWN (new enum value)
-- No existing row is rewritten and nothing is backfilled.
--
-- Rollback:
--   DROP TABLE IF EXISTS "vendor_kyc_notices";
--   DROP TABLE IF EXISTS "vendor_performance_snapshots";
--   ALTER TABLE "vendors" DROP COLUMN IF EXISTS "kycRestrictedAt";
--   ALTER TABLE "products" DROP COLUMN IF EXISTS "completenessScore";
--   (the enum value is left in place — removing it requires a type rewrite)

ALTER TYPE "DocumentVerificationStatus" ADD VALUE IF NOT EXISTS 'EXPIRY_UNKNOWN';

ALTER TABLE "vendors" ADD COLUMN IF NOT EXISTS "kycRestrictedAt" TIMESTAMP(3);

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "completenessScore" INTEGER;

CREATE TABLE IF NOT EXISTS "vendor_performance_snapshots" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "periodDays" INTEGER NOT NULL DEFAULT 30,
  "configVersion" TEXT,
  "orderCount" INTEGER,
  "acceptRate" DOUBLE PRECISION,
  "medianAcceptMinutes" DOUBLE PRECISION,
  "onTimeDispatchRate" DOUBLE PRECISION,
  "avgDispatchDelayHours" DOUBLE PRECISION,
  "vendorCancelRate" DOUBLE PRECISION,
  "qualifiedProductCount" INTEGER,
  "avgCompletenessPct" DOUBLE PRECISION,
  "grossRevenue" DECIMAL(18,4),
  "revenueGrowthPct" DOUBLE PRECISION,
  "repeatBuyerRate" DOUBLE PRECISION,
  "avgRating" DOUBLE PRECISION,
  "returnRate" DOUBLE PRECISION,
  "refundRate" DOUBLE PRECISION,
  "kycValidWeightPct" DOUBLE PRECISION,
  "kycStatus" TEXT,
  "lastLoginAt" TIMESTAMP(3),
  "activeDays30" INTEGER,
  "sampleSizes" JSONB,
  "overallScore" DOUBLE PRECISION,
  "grade" TEXT,
  "coveragePct" DOUBLE PRECISION,
  "groupScores" JSONB,
  "flags" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vendor_performance_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_performance_snapshots_vendorId_day_key"
  ON "vendor_performance_snapshots"("vendorId", "day");

CREATE INDEX IF NOT EXISTS "vendor_performance_snapshots_day_idx"
  ON "vendor_performance_snapshots"("day");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'vendor_performance_snapshots_vendorId_fkey'
  ) THEN
    ALTER TABLE "vendor_performance_snapshots"
      ADD CONSTRAINT "vendor_performance_snapshots_vendorId_fkey"
      FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "vendor_kyc_notices" (
  "id" TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  "window" INTEGER NOT NULL,
  "notifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vendor_kyc_notices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_kyc_notices_documentId_window_key"
  ON "vendor_kyc_notices"("documentId", "window");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'vendor_kyc_notices_documentId_fkey'
  ) THEN
    ALTER TABLE "vendor_kyc_notices"
      ADD CONSTRAINT "vendor_kyc_notices_documentId_fkey"
      FOREIGN KEY ("documentId") REFERENCES "vendor_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
