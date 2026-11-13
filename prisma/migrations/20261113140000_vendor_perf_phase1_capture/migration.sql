-- Vendor Performance Phase 1 — data capture (2026-11-13).
--
-- ADDITIVE ONLY: nullable columns, one defaulted column, one new table and
-- its indexes. No row is rewritten, converted or deleted, and nothing here
-- changes existing behavior on its own. No backfill: existing vendor orders
-- keep NULL acceptedAt / promisedDispatchAt / cancelledByType / cancelReason,
-- and existing documents keep NULL issuedAt / expiresAt.
--
-- 1. vendors.handlingDays — dispatch SLA source (default 2, matches the value
--    used by the capture code before the column existed as a constant).
-- 2. vendor_orders.acceptedAt — first CONFIRMED -> PROCESSING only.
-- 3. vendor_orders.promisedDispatchAt — order createdAt + handlingDays.
-- 4. vendor_orders.cancelledByType / cancelReason — actor + free-text reason.
-- 5. vendor_order_status_events — append-only transition log.
-- 6. vendor_documents.issuedAt / expiresAt — KYC validity window.
-- 7. Composite covering indexes for vendor-scoped order screens.
--
-- Rollback:
--   DROP TABLE IF EXISTS "vendor_order_status_events";
--   DROP INDEX IF EXISTS "vendor_orders_vendorId_status_idx";
--   DROP INDEX IF EXISTS "vendor_orders_vendorId_deliveredAt_idx";
--   DROP INDEX IF EXISTS "vendor_documents_expiresAt_idx";
--   ALTER TABLE "vendor_orders"
--     DROP COLUMN IF EXISTS "acceptedAt", DROP COLUMN IF EXISTS "promisedDispatchAt",
--     DROP COLUMN IF EXISTS "cancelledByType", DROP COLUMN IF EXISTS "cancelReason";
--   ALTER TABLE "vendor_documents"
--     DROP COLUMN IF EXISTS "issuedAt", DROP COLUMN IF EXISTS "expiresAt";
--   ALTER TABLE "vendors"
--     DROP COLUMN IF EXISTS "handlingDays";

-- 1. Vendor dispatch SLA
ALTER TABLE "vendors"
  ADD COLUMN IF NOT EXISTS "handlingDays" INTEGER NOT NULL DEFAULT 2;

-- 2-4. Vendor order capture columns
ALTER TABLE "vendor_orders"
  ADD COLUMN IF NOT EXISTS "acceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "promisedDispatchAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cancelledByType" TEXT,
  ADD COLUMN IF NOT EXISTS "cancelReason" TEXT;

-- 7. Vendor-scoped order screens (list by status, delivered history)
CREATE INDEX IF NOT EXISTS "vendor_orders_vendorId_status_idx"
  ON "vendor_orders"("vendorId", "status");
CREATE INDEX IF NOT EXISTS "vendor_orders_vendorId_deliveredAt_idx"
  ON "vendor_orders"("vendorId", "deliveredAt");

-- 6. KYC document validity
ALTER TABLE "vendor_documents"
  ADD COLUMN IF NOT EXISTS "issuedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "vendor_documents_expiresAt_idx"
  ON "vendor_documents"("expiresAt");

-- 5. Append-only status transition log
CREATE TABLE IF NOT EXISTS "vendor_order_status_events" (
  "id" TEXT NOT NULL,
  "vendorOrderId" TEXT NOT NULL,
  "fromStatus" "OrderStatus",
  "toStatus" "OrderStatus" NOT NULL,
  "actorType" TEXT NOT NULL,
  "actorId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vendor_order_status_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "vendor_order_status_events_vendorOrderId_createdAt_idx"
  ON "vendor_order_status_events"("vendorOrderId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'vendor_order_status_events_vendorOrderId_fkey'
  ) THEN
    ALTER TABLE "vendor_order_status_events"
      ADD CONSTRAINT "vendor_order_status_events_vendorOrderId_fkey"
      FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
