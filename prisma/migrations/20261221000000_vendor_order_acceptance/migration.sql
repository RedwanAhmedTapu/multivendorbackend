-- P1-1: Vendor Order Acceptance Workflow (additive only).
-- Current-state columns on vendor_orders + append-only acceptance event log.

ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "acceptanceStatus" TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "acceptanceDeadlineAt" TIMESTAMP(3);
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3);
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "rejectedById" TEXT;
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT;
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "expiredAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "vendor_order_acceptance_events" (
    "id" TEXT NOT NULL,
    "vendorOrderId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "reason" TEXT,
    "deadlineAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vendor_order_acceptance_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "vendor_order_acceptance_events_vendorOrderId_createdAt_idx"
    ON "vendor_order_acceptance_events"("vendorOrderId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'vendor_order_acceptance_events_vendorOrderId_fkey'
  ) THEN
    ALTER TABLE "vendor_order_acceptance_events"
      ADD CONSTRAINT "vendor_order_acceptance_events_vendorOrderId_fkey"
      FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill (verified against live census): lifecycle-proven progression =
-- ACCEPTED; cancelled legs = NOT_APPLICABLE; CONFIRMED/PENDING legs stay
-- PENDING with NULL deadline (legacy grace — the timeout job skips NULL).
UPDATE "vendor_orders" SET "acceptanceStatus" = 'ACCEPTED'
WHERE "status" IN ('PROCESSING','PACKAGING','SHIPPED','DELIVERED','RETURNED','FAILED_TO_DELIVER')
  AND "acceptanceStatus" = 'PENDING';

UPDATE "vendor_orders" SET "acceptanceStatus" = 'NOT_APPLICABLE'
WHERE "status" = 'CANCELLED' AND "acceptanceStatus" = 'PENDING';

CREATE INDEX IF NOT EXISTS "vendor_orders_acceptanceStatus_acceptanceDeadlineAt_idx"
    ON "vendor_orders"("acceptanceStatus", "acceptanceDeadlineAt");
