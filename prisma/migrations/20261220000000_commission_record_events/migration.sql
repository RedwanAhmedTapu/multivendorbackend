-- K4: CommissionRecord event-sourced writer support (additive only).
-- commission_records has had no writer; table is expected empty, but all
-- statements are defensive (IF NOT EXISTS) regardless.
ALTER TABLE "commission_records" ADD COLUMN IF NOT EXISTS "eventKey" TEXT;
ALTER TABLE "commission_records" ADD COLUMN IF NOT EXISTS "rateSource" TEXT;
ALTER TABLE "commission_records" ADD COLUMN IF NOT EXISTS "reversesRecordId" TEXT;

-- Backfill eventKey for any pre-existing rows (none expected — no writer
-- ever existed) so the NOT NULL + UNIQUE constraint can be applied safely.
UPDATE "commission_records" SET "eventKey" = 'legacy:' || "id" WHERE "eventKey" IS NULL;

ALTER TABLE "commission_records" ALTER COLUMN "eventKey" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "commission_records_eventKey_key" ON "commission_records"("eventKey");
CREATE INDEX IF NOT EXISTS "commission_records_orderItemId_idx" ON "commission_records"("orderItemId");
CREATE INDEX IF NOT EXISTS "commission_records_reversesRecordId_idx" ON "commission_records"("reversesRecordId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'commission_records_reversesRecordId_fkey'
  ) THEN
    ALTER TABLE "commission_records"
      ADD CONSTRAINT "commission_records_reversesRecordId_fkey"
      FOREIGN KEY ("reversesRecordId") REFERENCES "commission_records"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
