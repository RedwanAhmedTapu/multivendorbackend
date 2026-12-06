-- Payout Step 2 / Migration B3 — append-only transfer event log and reversals
-- (2026-11-23).
--
-- ADDITIVE ONLY. payout_transactions is event-sourced: one row per state
-- transition grouped by attemptId, never an UPDATE. This keeps the earlier
-- rule that "transfer not sent", "definitively failed" and "ambiguous" are
-- never conflated. payout_reversals is a separate append-only record.
--
-- verificationLevel lets historical "paid" items be imported as
-- RECORDED_ONLY; they must never be presented as statement-verified.

DO $$ BEGIN
  CREATE TYPE "PayoutTransactionEvent" AS ENUM
    ('INITIATED', 'SENT', 'CONFIRMED', 'FAILED', 'AMBIGUOUS', 'REVERSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "PayoutTransactionSource" AS ENUM ('MANUAL', 'PROVIDER', 'BACKFILL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "PayoutVerificationLevel" AS ENUM
    ('RECORDED_ONLY', 'STATEMENT_VERIFIED', 'PROVIDER_CONFIRMED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "payout_transactions" (
  "id"                TEXT                      NOT NULL,
  "attemptId"         TEXT                      NOT NULL,
  "itemId"            TEXT                      NOT NULL,
  "batchId"           TEXT,
  "vendorId"          TEXT                      NOT NULL,
  "amount"            DECIMAL(18,2)             NOT NULL,
  "method"            TEXT                      NOT NULL,
  "reference"         TEXT,
  "externalRef"       TEXT,
  "event"             "PayoutTransactionEvent"  NOT NULL,
  "source"            "PayoutTransactionSource" NOT NULL DEFAULT 'MANUAL',
  "verificationLevel" "PayoutVerificationLevel" NOT NULL DEFAULT 'RECORDED_ONLY',
  "failureCode"       TEXT,
  "failureReason"     TEXT,
  "rawResponse"       JSONB,
  "actorUserId"       TEXT,
  "createdAt"         TIMESTAMP(3)              NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payout_transactions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payout_transactions_attemptId_event_key"
  ON "payout_transactions"("attemptId", "event");
CREATE INDEX IF NOT EXISTS "payout_transactions_itemId_idx"
  ON "payout_transactions"("itemId");
CREATE INDEX IF NOT EXISTS "payout_transactions_vendorId_createdAt_idx"
  ON "payout_transactions"("vendorId", "createdAt");
CREATE INDEX IF NOT EXISTS "payout_transactions_event_createdAt_idx"
  ON "payout_transactions"("event", "createdAt");

CREATE TABLE IF NOT EXISTS "payout_reversals" (
  "id"                TEXT          NOT NULL,
  "itemId"            TEXT          NOT NULL,
  "attemptId"         TEXT,
  "batchId"           TEXT,
  "vendorId"          TEXT          NOT NULL,
  "amount"            DECIMAL(18,2) NOT NULL,
  "reason"            TEXT          NOT NULL,
  "voucherId"         TEXT,
  "method"            TEXT,
  "reversalReference" TEXT,
  "reversedBy"        TEXT,
  "reversedAt"        TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "note"              TEXT,
  CONSTRAINT "payout_reversals_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "payout_reversals_itemId_idx"
  ON "payout_reversals"("itemId");
CREATE INDEX IF NOT EXISTS "payout_reversals_vendorId_reversedAt_idx"
  ON "payout_reversals"("vendorId", "reversedAt");

-- Rollback: DROP TABLE IF EXISTS "payout_reversals"; DROP TABLE IF EXISTS "payout_transactions";
--           DROP TYPE IF EXISTS "PayoutTransactionEvent"; DROP TYPE IF EXISTS "PayoutTransactionSource";
--           DROP TYPE IF EXISTS "PayoutVerificationLevel";
