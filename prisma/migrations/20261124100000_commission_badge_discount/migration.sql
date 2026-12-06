-- Commission badge discounts (2026-11-24).
--
-- ADDITIVE ONLY. A badge no longer replaces the category/global rate; it
-- subtracts a discount from it:
--   FIXED_POINTS  -> subtract N percentage points
--   PERCENT       -> subtract N% of the base rate
--   final = max(0, base - discount)
--
-- Existing rows keep their legacy absolute columns (baseRate / rate) which the
-- resolver stops reading. They default to a 0 discount, i.e. no change until an
-- admin saves a discount on the badge. No backfill (an absolute rate cannot be
-- converted to a discount without a per-category base).
--
-- lastRecalculatedAt records the last badge assignment recalculation (daily job
-- or manual "Recalculate") for display in the admin UI.

ALTER TABLE "badge_commission_rules"
  ADD COLUMN IF NOT EXISTS "discountType"       TEXT NOT NULL DEFAULT 'FIXED_POINTS',
  ADD COLUMN IF NOT EXISTS "discountValue"      DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastRecalculatedAt" TIMESTAMP(3);

ALTER TABLE "badge_category_overrides"
  ADD COLUMN IF NOT EXISTS "discountType"  TEXT NOT NULL DEFAULT 'FIXED_POINTS',
  ADD COLUMN IF NOT EXISTS "discountValue" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Rollback: drop the four columns above.
