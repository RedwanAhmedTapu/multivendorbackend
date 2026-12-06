-- Payout Step 2 / Migration B1 — per-cycle schedule overrides (2026-11-23).
--
-- ADDITIVE ONLY. A row for a cycle overrides the corresponding fields of the
-- existing platform_settings "payout.policy" value (which stays authoritative
-- for every cycle without a row). The table starts empty, so deploying this
-- migration changes no behaviour.

CREATE TABLE IF NOT EXISTS "payout_cycle_settings" (
  "id"              TEXT          NOT NULL,
  "cycle"           "PayoutCycle" NOT NULL,
  "runWeekday"      INTEGER,
  "runMonthDay"     INTEGER,
  "runTimeLocal"    TEXT          NOT NULL DEFAULT '10:00',
  "cutoffTimeLocal" TEXT,
  "minThreshold"    DECIMAL(18,2),
  "holdDays"        INTEGER,
  "active"          BOOLEAN       NOT NULL DEFAULT true,
  "createdById"     TEXT,
  "updatedById"     TEXT,
  "createdAt"       TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3)  NOT NULL,
  CONSTRAINT "payout_cycle_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "payout_cycle_settings_cycle_key"
  ON "payout_cycle_settings"("cycle");

-- Rollback: DROP TABLE IF EXISTS "payout_cycle_settings";
