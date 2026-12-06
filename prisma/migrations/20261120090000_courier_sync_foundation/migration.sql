-- Courier Integration Hub — Phase 1: durable sync foundation (2026-11-20).
--
-- ADDITIVE ONLY. No existing row is rewritten, no column is dropped or
-- narrowed, and nothing is backfilled.
--   · courier_provider_locations — provider's own location inventory (not a
--     mapping, not an internal location); unique (provider, external id).
--   · courier_sync_runs / courier_sync_batches — durable sync history,
--     checkpoints and per-batch error records; survive restarts.
--   · courier_serviceable_areas.legacyUnverified — defaults to TRUE so the
--     two pre-existing hand-made mappings are labelled "Legacy — Not
--     Verified" in the admin UI without any UPDATE. New mappings always
--     write false explicitly.
--   · partial UNIQUE (provider, syncType) WHERE status='RUNNING' — the
--     database backstop that prevents two concurrent syncs of the same
--     resource; the service checks first and reports a friendly 409.
--
-- Rollback (only if the phase is abandoned before any sync data matters):
--   DROP TABLE IF EXISTS "courier_sync_batches";
--   DROP TABLE IF EXISTS "courier_sync_runs";
--   DROP TABLE IF EXISTS "courier_provider_locations";
--   DROP TYPE IF EXISTS "CourierSyncBatchStatus";
--   DROP TYPE IF EXISTS "CourierSyncStatus";
--   DROP TYPE IF EXISTS "CourierSyncType";
--   ALTER TABLE "courier_serviceable_areas" DROP COLUMN IF EXISTS "legacyUnverified";

-- CreateEnum
CREATE TYPE "CourierSyncType" AS ENUM ('LOCATIONS', 'STORES');

-- CreateEnum
CREATE TYPE "CourierSyncStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'PARTIAL');

-- CreateEnum
CREATE TYPE "CourierSyncBatchStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "courier_serviceable_areas" ADD COLUMN     "legacyUnverified" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "courier_provider_locations" (
    "id" TEXT NOT NULL,
    "courierProviderId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalParentId" TEXT,
    "level" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameLocal" TEXT,
    "cityExternalId" TEXT,
    "zoneExternalId" TEXT,
    "areaExternalId" TEXT,
    "cityName" TEXT,
    "zoneName" TEXT,
    "areaName" TEXT,
    "providerCode" TEXT,
    "homeDeliveryAvailable" BOOLEAN NOT NULL DEFAULT true,
    "pickupAvailable" BOOLEAN NOT NULL DEFAULT false,
    "rawData" JSONB,
    "contentHash" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isPresent" BOOLEAN NOT NULL DEFAULT true,
    "deactivatedAt" TIMESTAMP(3),
    "lastSyncRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "courier_provider_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courier_sync_runs" (
    "id" TEXT NOT NULL,
    "courierProviderId" TEXT NOT NULL,
    "syncType" "CourierSyncType" NOT NULL,
    "status" "CourierSyncStatus" NOT NULL DEFAULT 'RUNNING',
    "initiatedBy" TEXT,
    "environment" TEXT NOT NULL DEFAULT 'SANDBOX',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "totalFetched" INTEGER NOT NULL DEFAULT 0,
    "totalCreated" INTEGER NOT NULL DEFAULT 0,
    "totalUpdated" INTEGER NOT NULL DEFAULT 0,
    "totalUnchanged" INTEGER NOT NULL DEFAULT 0,
    "totalMatched" INTEGER NOT NULL DEFAULT 0,
    "totalNeedsReview" INTEGER NOT NULL DEFAULT 0,
    "totalUnmatched" INTEGER NOT NULL DEFAULT 0,
    "totalFailed" INTEGER NOT NULL DEFAULT 0,
    "totalDeactivated" INTEGER NOT NULL DEFAULT 0,
    "currentCheckpoint" JSONB,
    "lastError" TEXT,
    "resumable" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "courier_sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courier_sync_batches" (
    "id" TEXT NOT NULL,
    "syncRunId" TEXT NOT NULL,
    "batchNumber" INTEGER NOT NULL,
    "checkpointBefore" JSONB,
    "checkpointAfter" JSONB,
    "status" "CourierSyncBatchStatus" NOT NULL DEFAULT 'RUNNING',
    "fetchedCount" INTEGER NOT NULL DEFAULT 0,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "errors" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "courier_sync_batches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "courier_provider_locations_courierProviderId_isPresent_idx" ON "courier_provider_locations"("courierProviderId", "isPresent");

-- CreateIndex
CREATE INDEX "courier_provider_locations_courierProviderId_level_idx" ON "courier_provider_locations"("courierProviderId", "level");

-- CreateIndex
CREATE UNIQUE INDEX "courier_provider_locations_courierProviderId_externalId_key" ON "courier_provider_locations"("courierProviderId", "externalId");

-- CreateIndex
CREATE INDEX "courier_sync_runs_courierProviderId_startedAt_idx" ON "courier_sync_runs"("courierProviderId", "startedAt");

-- CreateIndex
CREATE INDEX "courier_sync_runs_status_idx" ON "courier_sync_runs"("status");

-- CreateIndex
CREATE INDEX "courier_sync_batches_syncRunId_status_idx" ON "courier_sync_batches"("syncRunId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "courier_sync_batches_syncRunId_batchNumber_key" ON "courier_sync_batches"("syncRunId", "batchNumber");

-- AddForeignKey
ALTER TABLE "courier_provider_locations" ADD CONSTRAINT "courier_provider_locations_courierProviderId_fkey" FOREIGN KEY ("courierProviderId") REFERENCES "courier_providers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courier_sync_runs" ADD CONSTRAINT "courier_sync_runs_courierProviderId_fkey" FOREIGN KEY ("courierProviderId") REFERENCES "courier_providers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courier_sync_batches" ADD CONSTRAINT "courier_sync_batches_syncRunId_fkey" FOREIGN KEY ("syncRunId") REFERENCES "courier_sync_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One RUNNING sync per (provider, resource). Prisma cannot express a partial
-- index, so it lives here; the service also pre-checks for a friendly error.
CREATE UNIQUE INDEX IF NOT EXISTS "courier_sync_runs_one_running"
  ON "courier_sync_runs" ("courierProviderId", "syncType")
  WHERE "status" = 'RUNNING';
