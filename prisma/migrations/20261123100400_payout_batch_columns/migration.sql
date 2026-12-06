-- Payout Step 2 / Migration B4 — batch cycle window, export and maker-checker
-- metadata (2026-11-23).
--
-- ADDITIVE ONLY (nullable columns + one boolean default + one index).
--
-- Every vendor belongs to exactly ONE cycle: VendorPayoutRule.cycle, else the
-- platform default in payout.policy. A run only includes vendors of that
-- cycle. Auto-proposal is idempotent per (cycle, periodKey) — the partial
-- unique index in Migration C applies only to systemCreated batches.
--
-- Maker-checker: a manual batch is created by one admin and approved by a
-- different admin (approvedById <> createdById, enforced in Migration C).
-- Auto batches are created by the system actor (User.isSystemActor) and still
-- require a human admin to approve.

ALTER TABLE "payout_batches"
  ADD COLUMN IF NOT EXISTS "cycle"                "PayoutCycle",
  ADD COLUMN IF NOT EXISTS "periodKey"            TEXT,
  ADD COLUMN IF NOT EXISTS "exportedById"         TEXT,
  ADD COLUMN IF NOT EXISTS "exportedAt"           TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "exportFormat"         TEXT,
  ADD COLUMN IF NOT EXISTS "exportFileHash"       TEXT,
  ADD COLUMN IF NOT EXISTS "approvedSnapshotHash" TEXT,
  ADD COLUMN IF NOT EXISTS "failedReason"         TEXT,
  ADD COLUMN IF NOT EXISTS "failureCode"          TEXT,
  ADD COLUMN IF NOT EXISTS "systemCreated"        BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "payout_batches_cycle_periodKey_idx"
  ON "payout_batches"("cycle", "periodKey");

-- Rollback: drop the index and the ten columns above (all nullable except
-- systemCreated, which has a default and can be dropped safely).
