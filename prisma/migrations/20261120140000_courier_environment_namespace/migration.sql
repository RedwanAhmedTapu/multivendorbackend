-- Courier catalogue environment namespace (SANDBOX | PRODUCTION).
--
-- ADDITIVE ONLY: two nullable-safe columns with a default, two backfills, and
-- index replacement. No table is dropped, no column is dropped, and no row is
-- deleted (no DELETE / TRUNCATE anywhere). The only DROP statements remove
-- INDEXES: the old unique indexes would forbid the same provider area id from
-- existing in both environments, so they are replaced by environment-aware
-- ones. Index replacement loses no data.

-- 1. Columns (idempotent so a manual re-run is harmless).
ALTER TABLE "courier_provider_locations"
  ADD COLUMN IF NOT EXISTS "environment" "Environment" NOT NULL DEFAULT 'SANDBOX';

ALTER TABLE "courier_serviceable_areas"
  ADD COLUMN IF NOT EXISTS "environment" "Environment" NOT NULL DEFAULT 'SANDBOX';

-- 2. Backfill provider inventory from the sync run that produced each row.
--    Rows with no run provenance keep the SANDBOX default. Already-assigned
--    rows are not touched, so re-running is a no-op.
UPDATE "courier_provider_locations" AS l
SET "environment" = CASE
  WHEN r."environment" = 'PRODUCTION' THEN 'PRODUCTION'::"Environment"
  ELSE 'SANDBOX'::"Environment"
END
FROM "courier_sync_runs" AS r
WHERE l."lastSyncRunId" = r."id"
  AND l."environment" = 'SANDBOX'::"Environment";

-- 3. Legacy serviceable-area rows have no run provenance. Before this
--    migration every lookup was environment-agnostic and the booking/pricing
--    defaults were PRODUCTION, so legacy rows keep that behaviour. Only
--    pre-existing legacy rows are updated; matcher/admin rows are written
--    with legacyUnverified = false and are never touched by this statement.
UPDATE "courier_serviceable_areas"
SET "environment" = 'PRODUCTION'::"Environment"
WHERE "legacyUnverified" = true
  AND "environment" = 'SANDBOX'::"Environment";

-- 4. Environment-aware identities and lookups.
DROP INDEX IF EXISTS "courier_provider_locations_courierProviderId_externalId_key";
CREATE UNIQUE INDEX "courier_provider_locations_courierProviderId_externalId_environment_key"
  ON "courier_provider_locations"("courierProviderId", "externalId", "environment");

DROP INDEX IF EXISTS "courier_provider_locations_courierProviderId_isPresent_idx";
CREATE INDEX "courier_provider_locations_courierProviderId_environment_isPresent_idx"
  ON "courier_provider_locations"("courierProviderId", "environment", "isPresent");

DROP INDEX IF EXISTS "courier_serviceable_areas_courierProviderId_courierAreaId_key";
CREATE UNIQUE INDEX "courier_serviceable_areas_courierProviderId_courierAreaId_environment_key"
  ON "courier_serviceable_areas"("courierProviderId", "courierAreaId", "environment");

DROP INDEX IF EXISTS "courier_serviceable_areas_courierProviderId_locationId_idx";
CREATE INDEX "courier_serviceable_areas_courierProviderId_locationId_environment_idx"
  ON "courier_serviceable_areas"("courierProviderId", "locationId", "environment");
