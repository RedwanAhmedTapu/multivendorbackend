-- Payout Step 2 / Migration B8 — accounting-hardening schema support
-- (2026-11-23).
--
-- ADDITIVE ONLY.
--
-- 1. VendorPayable lifetime reversal counters. Reversals must not increase
--    totalPayable / totalSales / totalPayable-derived figures; they are counted
--    separately here.
-- 2. AccountingAudit.onBehalfOfUserId / actorSource so an order-cancel
--    reversal that posts under the system actor still names the real
--    initiator. Deliberately not an FK (the id may be a customer).
-- 3. User.isSystemActor — the single system identity used for auto-created
--    batches and internal ledger postings. Seeded separately
--    (prisma/seed-system-actor.ts); the partial unique index lives in
--    Migration C.

ALTER TABLE "vendor_payables"
  ADD COLUMN IF NOT EXISTS "totalReversedAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "totalReversals"      INTEGER       NOT NULL DEFAULT 0;

ALTER TABLE "accounting_audit"
  ADD COLUMN IF NOT EXISTS "onBehalfOfUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "actorSource"      TEXT;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "isSystemActor" BOOLEAN NOT NULL DEFAULT false;

-- Rollback: drop the five columns above.
