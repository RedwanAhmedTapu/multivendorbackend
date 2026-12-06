-- Payout Step 2 / Migration B2 — durable hold history (2026-11-23).
--
-- ADDITIVE ONLY. payout_batch_items.status = HELD remains the operational
-- state and is reserved for admin/system holds. A vendor without a verified
-- payout account is NOT turned into a HELD item; it is excluded from batch
-- building and surfaced in Pending with reason NO_VERIFIED_ACCOUNT.
--
-- Resume semantics (service layer, one transaction, lock order batch -> item
-- -> vendor payable):
--   old item  -> CANCELLED with heldReason 'RELEASED_INTO:<batchNumber>'
--   hold row  -> RELEASED with releasedIntoBatchId
--   new item  -> created in the target open batch with resumedFromItemId
-- The old item leaves the one-open-item partial index before the new row is
-- inserted, so the index is never violated.

DO $$ BEGIN
  CREATE TYPE "PayoutHoldStatus" AS ENUM ('ACTIVE', 'RELEASED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "PayoutHoldSource" AS ENUM ('MANUAL', 'SYSTEM', 'BACKFILL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "payout_holds" (
  "id"                  TEXT               NOT NULL,
  "vendorId"            TEXT               NOT NULL,
  "batchId"             TEXT,
  "itemId"              TEXT,
  "reason"              TEXT               NOT NULL,
  "heldBy"              TEXT,
  "heldAt"              TIMESTAMP(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "status"              "PayoutHoldStatus" NOT NULL DEFAULT 'ACTIVE',
  "releasedBy"          TEXT,
  "releasedAt"          TIMESTAMP(3),
  "releaseNote"         TEXT,
  "releasedIntoBatchId" TEXT,
  "source"              "PayoutHoldSource" NOT NULL DEFAULT 'MANUAL',
  CONSTRAINT "payout_holds_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "payout_holds_vendorId_status_idx"
  ON "payout_holds"("vendorId", "status");
CREATE INDEX IF NOT EXISTS "payout_holds_itemId_status_idx"
  ON "payout_holds"("itemId", "status");
CREATE INDEX IF NOT EXISTS "payout_holds_batchId_idx"
  ON "payout_holds"("batchId");

-- Rollback: DROP TABLE IF EXISTS "payout_holds";
--           DROP TYPE IF EXISTS "PayoutHoldStatus"; DROP TYPE IF EXISTS "PayoutHoldSource";
