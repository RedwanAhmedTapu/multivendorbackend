// scripts/_tmp-prod-readiness.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);
try {
  console.log("=== active providers ===");
  console.log(JSON.stringify(await q(`SELECT id,name,"isActive" FROM courier_providers ORDER BY name`)));

  console.log("=== PRODUCTION platform creds ===");
  console.log(JSON.stringify(await q(`
    SELECT "courierProviderId", count(*)::int AS n
    FROM courier_credentials
    WHERE environment='PRODUCTION' AND "isActive"=true AND "vendorId" IS NULL
    GROUP BY 1 ORDER BY 1`)));

  console.log("=== latest PRODUCTION connection check per provider ===");
  console.log(JSON.stringify(await q(`
    SELECT DISTINCT ON ("courierProviderId")
      "courierProviderId", ok, "checkedAt",
      (now() - "checkedAt") < interval '24 hours' AS within_24h
    FROM courier_connection_checks
    WHERE environment='PRODUCTION'
    ORDER BY "courierProviderId", "checkedAt" DESC`)));

  console.log("=== PRODUCTION serviceable areas (active) ===");
  console.log(JSON.stringify(await q(`
    SELECT count(*)::int AS n FROM courier_serviceable_areas
    WHERE environment='PRODUCTION' AND "isActive"=true`)));

  console.log("=== PRODUCTION warehouse pickup mappings (ACTIVE) ===");
  console.log(JSON.stringify(await q(`
    SELECT count(*)::int AS n
    FROM warehouse_courier_pickups p
    JOIN courier_credentials c ON c.id = p."courierCredentialId"
    WHERE p.status='ACTIVE' AND c.environment='PRODUCTION'`)));

  console.log("=== RUNNING sync runs ===");
  console.log(JSON.stringify(await q(`
    SELECT "courierProviderId", environment, count(*)::int AS n
    FROM courier_sync_runs WHERE status='RUNNING' GROUP BY 1,2`)));

  console.log("=== platform_settings courier.* ===");
  console.log(JSON.stringify(await q(`SELECT key,value FROM platform_settings WHERE key LIKE 'courier.%'`)));

  console.log("=== audit_logs courier env actions (recent) ===");
  console.log(JSON.stringify(await q(`
    SELECT id,"userId",action,"entityId","createdAt"
    FROM audit_logs WHERE action='COURIER_ACTIVE_ENVIRONMENT_CHANGED'
    ORDER BY "createdAt" DESC LIMIT 5`)));
} finally {
  await prisma.$disconnect();
}
