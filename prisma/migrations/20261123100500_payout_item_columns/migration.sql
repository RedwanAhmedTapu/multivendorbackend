-- Payout Step 2 / Migration B5 — item resume link, account snapshot and
-- paid-without-proof exception (2026-11-23).
--
-- ADDITIVE ONLY (all nullable; paidWithoutProof has a default).
--
-- The full account number is NEVER copied onto the item. paymentAccountId is
-- the immutable pointer; the masked fields are for display and export. Reads
-- that need the full number resolve it from vendor_payment_accounts under the
-- payout:view-sensitive permission. The FK is ON DELETE RESTRICT so a
-- referenced account cannot disappear.
--
-- Account snapshot lifecycle: written when the item is built and refreshed
-- while the batch is DRAFT/PENDING_APPROVAL; frozen once the batch is
-- APPROVED/EXPORTED (trigger in Migration C).

ALTER TABLE "payout_batch_items"
  ADD COLUMN IF NOT EXISTS "resumedFromItemId"        TEXT,
  ADD COLUMN IF NOT EXISTS "paymentAccountId"         TEXT,
  ADD COLUMN IF NOT EXISTS "paymentMethod"            TEXT,
  ADD COLUMN IF NOT EXISTS "paymentProviderName"      TEXT,
  ADD COLUMN IF NOT EXISTS "accountHolderNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "maskedNumberSnapshot"     TEXT,
  ADD COLUMN IF NOT EXISTS "accountSnapshotHash"      TEXT,
  ADD COLUMN IF NOT EXISTS "accountSnapshotAt"        TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "paidWithoutProof"         BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "paidWithoutProofReason"   TEXT,
  ADD COLUMN IF NOT EXISTS "paidWithoutProofById"     TEXT;

DO $$ BEGIN
  ALTER TABLE "payout_batch_items"
    ADD CONSTRAINT "payout_batch_items_paymentAccountId_fkey"
    FOREIGN KEY ("paymentAccountId") REFERENCES "vendor_payment_accounts"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "payout_batch_items_vendorId_paidAt_idx"
  ON "payout_batch_items"("vendorId", "paidAt");
CREATE INDEX IF NOT EXISTS "payout_batch_items_status_createdAt_idx"
  ON "payout_batch_items"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "payout_batch_items_paymentAccountId_idx"
  ON "payout_batch_items"("paymentAccountId");

-- Rollback: drop the FK, the three indexes and the eleven columns above.
