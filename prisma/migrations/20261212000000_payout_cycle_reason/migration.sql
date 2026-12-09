-- Payout cycle settings: mandatory audit reason.
--
-- ADDITIVE ONLY. `lastChangeReason` stores the trimmed reason (>=30 chars)
-- supplied on every create/update of a payout cycle setting; the same reason
-- is also embedded in the PayoutAuditLog `after` JSON. Nullable so existing
-- rows remain valid.

ALTER TABLE "payout_cycle_settings"
  ADD COLUMN IF NOT EXISTS "lastChangeReason" TEXT;

-- Rollback: ALTER TABLE "payout_cycle_settings" DROP COLUMN IF EXISTS "lastChangeReason";
