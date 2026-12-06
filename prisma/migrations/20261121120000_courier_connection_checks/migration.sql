-- Courier connection-check history.
-- Additive only: one new table and two indexes. No existing table or column is
-- touched, and this file contains no DROP, DELETE or TRUNCATE.
--
-- No foreign keys on purpose: this is an operational history, so a row must
-- survive a credential being deleted or a provider row being edited.
-- "trigger" is a PostgreSQL keyword, hence every identifier is quoted.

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
