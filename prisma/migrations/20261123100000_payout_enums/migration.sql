-- Payout Step 2 / Migration A — enum values only (2026-11-23).
--
-- ADDITIVE ONLY: no table is touched and no row is rewritten. New values are
-- appended; PostgreSQL cannot later remove an enum value without recreating
-- the type, so this file is irreversible by design.
--
-- Requires PostgreSQL >= 12 to run inside a transaction (PG 12+ permits
-- ALTER TYPE ... ADD VALUE in a transaction as long as the value is not used
-- in the same transaction — it is not used here).
--
-- PayoutItemStatus.HELD already existed and is deliberately not added.

ALTER TYPE "PayoutCycle"       ADD VALUE IF NOT EXISTS 'DAILY';
ALTER TYPE "PayoutBatchStatus" ADD VALUE IF NOT EXISTS 'PENDING_APPROVAL';
ALTER TYPE "PayoutBatchStatus" ADD VALUE IF NOT EXISTS 'EXPORTED';
ALTER TYPE "PayoutBatchStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "PayoutItemStatus"  ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "PayoutItemStatus"  ADD VALUE IF NOT EXISTS 'REVERSED';

-- Rollback: not possible without recreating each enum type. Leave the values;
-- no reader treats them as active until the payout service writes them.
