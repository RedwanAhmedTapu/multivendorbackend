-- Payout Step 2 / Migration B7 — payout selection and verification on vendor
-- payment accounts (2026-11-23).
--
-- ADDITIVE ONLY. No existing column is changed. The legacy isDefault remains
-- the per-instrument-type default used elsewhere; isPayoutDefault is the one
-- account the vendor is paid into, across all types.
--
-- Lifecycle: new accounts start PENDING_VERIFICATION; only VERIFIED accounts
-- are selectable. A verified number is never edited in place — add a new
-- account and verify it (trigger in Migration C). CARD stores only
-- cardProcessor + merchantId (no PAN/CVV); with no card payout provider
-- integrated the UI hides CARD for payouts.
--
-- Grandfathering (cutover): existing active accounts are marked VERIFIED with
-- verificationSource = GRANDFATHERED and grandfatheredUntil = cutover + 60
-- days. After that instant they are not selectable until an admin verifies
-- them. See the idempotent backfill in Migration C.

DO $$ BEGIN
  CREATE TYPE "PayoutAccountStatus" AS ENUM
    ('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'DISABLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "PayoutAccountVerificationSource" AS ENUM ('MANUAL_ADMIN', 'GRANDFATHERED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "vendor_payment_accounts"
  ADD COLUMN IF NOT EXISTS "isPayoutDefault"    BOOLEAN                     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "payoutStatus"       "PayoutAccountStatus"       NOT NULL DEFAULT 'PENDING_VERIFICATION',
  ADD COLUMN IF NOT EXISTS "verifiedBy"         TEXT,
  ADD COLUMN IF NOT EXISTS "verifiedAt"         TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "verificationNote"   TEXT,
  ADD COLUMN IF NOT EXISTS "verificationSource" "PayoutAccountVerificationSource",
  ADD COLUMN IF NOT EXISTS "disabledReason"     TEXT,
  ADD COLUMN IF NOT EXISTS "grandfatheredUntil" TIMESTAMP(3);

-- Rollback: drop the eight columns above, then the two enum types.
