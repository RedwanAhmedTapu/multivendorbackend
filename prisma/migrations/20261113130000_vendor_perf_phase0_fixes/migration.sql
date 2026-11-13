-- Vendor Performance Phase 0 — bug-fix schema (2026-11-13).
--
-- ADDITIVE ONLY: nullable columns and one index. No row is rewritten or
-- deleted, and no existing column changes type or nullability.
--
-- 1. vendor_documents.rejectionReason — vendor.service.updateDocumentStatus()
--    already wrote this field; the column did not exist, so the write failed
--    (TypeScript + runtime). Admin verification UI already reads it back.
-- 2. support_tickets.orderRef — Order.id is a cuid String, while the legacy
--    support_tickets.orderId is Int and could never reference an order. The
--    legacy column is left untouched (deprecated, never backfilled).
-- 3. support_tickets.vendorId — lets a complaint be attributed to a vendor.
--    Deliberately no FK: existing rows are unattributed and a nullable FK
--    would still need a backfill/cleanup policy before it could be enforced.

ALTER TABLE "vendor_documents"
  ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT;

ALTER TABLE "support_tickets"
  ADD COLUMN IF NOT EXISTS "orderRef" TEXT,
  ADD COLUMN IF NOT EXISTS "vendorId" TEXT;

CREATE INDEX IF NOT EXISTS "support_tickets_vendorId_idx"
  ON "support_tickets"("vendorId");

-- Rollback:
--   DROP INDEX IF EXISTS "support_tickets_vendorId_idx";
--   ALTER TABLE "support_tickets"
--     DROP COLUMN IF EXISTS "vendorId", DROP COLUMN IF EXISTS "orderRef";
--   ALTER TABLE "vendor_documents"
--     DROP COLUMN IF EXISTS "rejectionReason";
