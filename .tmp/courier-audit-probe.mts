import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();

// locations by level + seeded
const locLevels = await p.$queryRawUnsafe<any[]>(`
  SELECT level::text AS level,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE "external_code" LIKE 'SEED-BD-%')::int AS seeded,
         COUNT(*) FILTER (WHERE "external_code" IS NULL)::int AS no_code
  FROM locations GROUP BY level ORDER BY level`);
console.log("LOCATIONS BY LEVEL:", JSON.stringify(locLevels, null, 1));

// thanas: seeded vs unseeded, parent district presence
const thanaStats = await p.$queryRawUnsafe<any[]>(`
  SELECT COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE "external_code" LIKE 'SEED-BD-%')::int AS seeded,
         COUNT(*) FILTER (WHERE parent_id IS NULL)::int AS no_parent,
         COUNT(*) FILTER (WHERE "external_code" IS NULL AND parent_id IS NOT NULL)::int AS unseeded_with_parent
  FROM locations WHERE level = 'THANA'`);
console.log("THANA STATS:", JSON.stringify(thanaStats));

// sample unseeded thanas
const unseeded = await p.$queryRawUnsafe<any[]>(`
  SELECT l.id, l.name, l.external_code, l.parent_id, d.name AS district
  FROM locations l LEFT JOIN locations d ON d.id = l.parent_id
  WHERE l.level='THANA' AND (l.external_code IS NULL OR l.external_code NOT LIKE 'SEED-BD-%')
  ORDER BY l.name LIMIT 25`);
console.log("UNSEEDED THANAS SAMPLE:", JSON.stringify(unseeded, null, 1));

// districts
const districts = await p.$queryRawUnsafe<any[]>(`
  SELECT level::text AS level, COUNT(*)::int AS n FROM locations WHERE level IN ('DISTRICT','DIVISION') GROUP BY level`);
console.log("DISTRICTS/DIVISIONS:", JSON.stringify(districts));

// mappings
const maps = await p.$queryRawUnsafe<any[]>(`
  SELECT csa.id, csa."courierProviderId", cp.name AS provider, csa.environment::text AS env,
         csa."locationId", l.name AS loc_name, d.name AS district,
         csa."courierAreaId", csa."courierZoneId", csa."courierCityId",
         csa."courierAreaName", csa."courierZoneName", csa."isActive", csa."legacyUnverified",
         csa."lastSyncedAt"
  FROM courier_serviceable_areas csa
  JOIN courier_providers cp ON cp.id = csa."courierProviderId"
  LEFT JOIN locations l ON l.id = csa."locationId"
  LEFT JOIN locations d ON d.id = l.parent_id
  ORDER BY cp.name, csa.environment`);
console.log("MAPPINGS:", JSON.stringify(maps, null, 1));

// provider locations counts
const provLoc = await p.$queryRawUnsafe<any[]>(`
  SELECT cpl."courierProviderId", cp.name AS provider, cpl.environment::text AS env,
         cpl.level, COUNT(*)::int AS n,
         COUNT(*) FILTER (WHERE cpl."isPresent")::int AS present
  FROM courier_provider_locations cpl
  JOIN courier_providers cp ON cp.id = cpl."courierProviderId"
  GROUP BY 1,2,3,4 ORDER BY 2,3,4`);
console.log("PROVIDER LOCATIONS:", JSON.stringify(provLoc, null, 1));

// sync runs
const runs = await p.$queryRawUnsafe<any[]>(`
  SELECT r.id, cp.name AS provider, r."syncType"::text, r.status::text, r.environment,
         r."startedAt", r."completedAt", r."totalFetched", r."totalCreated", r."totalUpdated",
         r."totalFailed", r."totalDeactivated", r.resumable, r."lastError", r."currentCheckpoint"
  FROM courier_sync_runs r JOIN courier_providers cp ON cp.id = r."courierProviderId"
  ORDER BY r."startedAt" DESC LIMIT 15`);
console.log("SYNC RUNS:", JSON.stringify(runs, null, 1));

// providers
const providers = await p.$queryRawUnsafe<any[]>(`SELECT id, name, slug, "isActive" FROM courier_providers`);
console.log("PROVIDERS:", JSON.stringify(providers));

await p.$disconnect();
