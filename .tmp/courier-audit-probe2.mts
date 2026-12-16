import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();

// batches for the cancelled run
const batches = await p.$queryRawUnsafe<any[]>(`
  SELECT "batchNumber", status::text, "fetchedCount", "processedCount", "errorCount",
         "startedAt", "completedAt", errors
  FROM courier_sync_batches WHERE "syncRunId"='cmxotexgi0007o0pkkbtxz8z6'
  ORDER BY "batchNumber" DESC LIMIT 10`);
console.log("BATCHES:", JSON.stringify(batches, null, 1));

// distinct provider-location cities/zones present for pathao sandbox
const cities = await p.$queryRawUnsafe<any[]>(`
  SELECT "cityExternalId", "cityName", COUNT(*)::int AS zones
  FROM courier_provider_locations
  WHERE "courierProviderId"='pathao' AND environment='SANDBOX' AND level='ZONE' AND "isPresent"
  GROUP BY 1,2 ORDER BY 1`);
console.log("PATHAO SANDBOX ZONES BY CITY:", JSON.stringify(cities));

// thanas with parents (the '2')
const realThanas = await p.$queryRawUnsafe<any[]>(`
  SELECT l.id, l.name, l.external_code, d.name AS district, d.id AS district_id
  FROM locations l JOIN locations d ON d.id=l.parent_id
  WHERE l.level='THANA'`);
console.log("THANAS WITH PARENT:", JSON.stringify(realThanas, null, 1));

// district rows detail
const dists = await p.$queryRawUnsafe<any[]>(`SELECT id,name,external_code,parent_id FROM locations WHERE level='DISTRICT' ORDER BY name`);
console.log("DISTRICTS:", JSON.stringify(dists, null, 1));

// divisions
const divs = await p.$queryRawUnsafe<any[]>(`SELECT id,name,external_code FROM locations WHERE level='DIVISION'`);
console.log("DIVISIONS:", JSON.stringify(divs));

// redx provider locations any env
const redx = await p.$queryRawUnsafe<any[]>(`SELECT environment::text, level, COUNT(*)::int n FROM courier_provider_locations WHERE "courierProviderId"='redx' GROUP BY 1,2`);
console.log("REDX LOCATIONS:", JSON.stringify(redx));

// all sync runs summary
const allRuns = await p.$queryRawUnsafe<any[]>(`
  SELECT r.id, cp.name provider, r."syncType"::text, r.status::text, r.environment, r."startedAt", r."completedAt",
         r."totalFetched", r."totalFailed", r."lastError"
  FROM courier_sync_runs r JOIN courier_providers cp ON cp.id=r."courierProviderId" ORDER BY r."startedAt"`);
console.log("ALL RUNS:", JSON.stringify(allRuns, null, 1));

// audit log entries for mappings
const audits = await p.$queryRawUnsafe<any[]>(`
  SELECT action, "entityId", "createdAt", "userId" FROM audit_logs
  WHERE entity='CourierServicableAreas' ORDER BY "createdAt" DESC LIMIT 20`).catch(async e => {
    return await p.$queryRawUnsafe<any[]>(`SELECT action,"entityId","createdAt","userId" FROM "AuditLog" WHERE entity='CourierServicableAreas' ORDER BY "createdAt" DESC LIMIT 20`);
  });
console.log("MAPPING AUDIT:", JSON.stringify(audits, null, 1));

await p.$disconnect();
