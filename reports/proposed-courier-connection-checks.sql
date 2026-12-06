-- ============================================================================
-- PROPOSED: courier connection-check history — NOT APPLIED
-- ============================================================================
-- Additive only: one new table and two indexes. No existing table or column is
-- touched, and this file contains no DROP, DELETE or TRUNCATE.
--
-- Apply only after approval, then run:
--   npx prisma migrate resolve --applied <migration_name>   (if managed by hand)
-- or let Prisma own it: `npx prisma migrate dev` with these statements as the
-- migration body.
--
-- Design notes
--   * No foreign keys on purpose. This is an operational history: a row must
--     survive a credential being deleted or a provider row being edited.
--   * "trigger" is a PostgreSQL keyword, hence every identifier is quoted.
--   * category: AUTH_FAILED | RATE_LIMITED | TIMEOUT | NETWORK | BAD_URL |
--               SERVER_ERROR | SHAPE_MISMATCH | NOT_CONFIGURED | OK
--   * step:     TOKEN | READ_ONLY_CALL | HOST_CHECK  (NULL for run-level rows)
--   * trigger:  MANUAL_TEST | SYNC | BOOKING | QUOTE
--   * message is short, sanitized, and must never contain tokens or response bodies.
-- ============================================================================

CREATE TABLE "courier_connection_checks" (
    "id" TEXT NOT NULL,
    "courierProviderId" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "credentialId" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "trigger" TEXT NOT NULL,
    "step" TEXT,
    "ok" BOOLEAN NOT NULL,
    "category" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "latencyMs" INTEGER,
    "hostCalled" TEXT,
    "message" TEXT NOT NULL,
    "adminUserId" TEXT,

    CONSTRAINT "courier_connection_checks_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "courier_connection_checks_provider_env_checked_idx"
    ON "courier_connection_checks" ("courierProviderId", "environment", "checkedAt");

CREATE INDEX "courier_connection_checks_checkedAt_idx"
    ON "courier_connection_checks" ("checkedAt");
