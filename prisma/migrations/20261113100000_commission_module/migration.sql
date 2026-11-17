-- Admin Commission module (2026-11-13).
--
-- ADDITIVE ONLY: new tables/indexes, plus nullable/defaulted columns on
-- vendor_commissions. No row is converted or deleted.
--
-- Canonical unit after this migration: PERCENT (0-100) in
-- vendor_commissions, category_commissions, platform_settings and every API.
-- The read-only pre-check found vendor_commissions = 0 rows and
-- category_commissions = 0 rows, so no legacy fraction rows needed conversion.
-- If any row is added outside the admin UI before this migration runs, verify
-- its unit first: conversion must never be guessed.
--
-- Actual / previous rate values are never overwritten in place for history:
-- every admin write appends to commission_rate_history.
--
-- Rollback:
--   DROP TABLE "badge_category_overrides", "badge_commission_rules",
--     "vendor_badge_assignments", "vendor_badges",
--     "vendor_commission_adjustments", "commission_rate_history";
--   DROP INDEX IF EXISTS "vendor_commissions_vendor_wide_unique";
--   ALTER TABLE "vendor_commissions"
--     DROP COLUMN IF EXISTS "note", DROP COLUMN IF EXISTS "source",
--     DROP COLUMN IF EXISTS "updatedAt";
-- (Rolling back removes history only; current rates remain in their tables.)

-- AlterTable
ALTER TABLE "vendor_commissions"
  ADD COLUMN IF NOT EXISTS "note" TEXT,
  ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "vendor_commissions_vendorId_idx" ON "vendor_commissions"("vendorId");

-- H-01/H-02: one vendor-wide row per vendor (categoryId IS NULL).
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_commissions_vendor_wide_unique"
  ON "vendor_commissions"("vendorId") WHERE "categoryId" IS NULL;

CREATE TABLE IF NOT EXISTS "commission_rate_history" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "targetId" TEXT,
  "vendorId" TEXT,
  "categoryId" TEXT,
  "badgeId" TEXT,
  "oldRate" DECIMAL(6,2),
  "newRate" DECIMAL(6,2),
  "delta" DECIMAL(6,2),
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "batchId" TEXT,
  "note" TEXT,
  "actorId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "commission_rate_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "commission_rate_history_scope_createdAt_idx" ON "commission_rate_history"("scope","createdAt");
CREATE INDEX IF NOT EXISTS "commission_rate_history_vendorId_categoryId_idx" ON "commission_rate_history"("vendorId","categoryId");
CREATE INDEX IF NOT EXISTS "commission_rate_history_categoryId_createdAt_idx" ON "commission_rate_history"("categoryId","createdAt");
CREATE INDEX IF NOT EXISTS "commission_rate_history_badgeId_idx" ON "commission_rate_history"("badgeId");
CREATE INDEX IF NOT EXISTS "commission_rate_history_batchId_idx" ON "commission_rate_history"("batchId");

CREATE TABLE IF NOT EXISTS "vendor_commission_adjustments" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "value" DOUBLE PRECISION NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vendor_commission_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_commission_adjustments_vendorId_key" ON "vendor_commission_adjustments"("vendorId");

CREATE TABLE IF NOT EXISTS "vendor_badges" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "priority" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vendor_badges_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_badges_name_key" ON "vendor_badges"("name");

CREATE TABLE IF NOT EXISTS "vendor_badge_assignments" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "badgeId" TEXT NOT NULL,
  "mode" TEXT NOT NULL DEFAULT 'MANUAL',
  "validFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "validTo" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vendor_badge_assignments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_badge_assignments_vendorId_key" ON "vendor_badge_assignments"("vendorId");
CREATE INDEX IF NOT EXISTS "vendor_badge_assignments_badgeId_idx" ON "vendor_badge_assignments"("badgeId");

CREATE TABLE IF NOT EXISTS "badge_commission_rules" (
  "id" TEXT NOT NULL,
  "badgeId" TEXT NOT NULL,
  "mode" TEXT NOT NULL DEFAULT 'MANUAL',
  "baseRate" DOUBLE PRECISION NOT NULL,
  "priority" INTEGER NOT NULL DEFAULT 0,
  "conditions" JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "badge_commission_rules_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "badge_commission_rules_badgeId_idx" ON "badge_commission_rules"("badgeId");

CREATE TABLE IF NOT EXISTS "badge_category_overrides" (
  "id" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "rate" DOUBLE PRECISION NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "badge_category_overrides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "badge_category_overrides_ruleId_categoryId_key" ON "badge_category_overrides"("ruleId","categoryId");

-- Seed the two commission settings if missing (never overwrites an admin value).
INSERT INTO "platform_settings" ("id", "key", "value", "note", "updatedAt")
SELECT 'commission_default_rate_seed', 'commission_default_rate', '10', 'Global default commission % (level 4 fallback) - re-seedable', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "platform_settings" WHERE "key" = 'commission_default_rate');
INSERT INTO "platform_settings" ("id", "key", "value", "note", "updatedAt")
SELECT 'commission_vat_rate_seed', 'commission_vat_rate', 'same_as_line_tax', 'Number = commission VAT %; same_as_line_tax = per-line SKU taxRate (interim)', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "platform_settings" WHERE "key" = 'commission_vat_rate');
