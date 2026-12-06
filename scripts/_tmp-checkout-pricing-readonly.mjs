// scripts/_tmp-checkout-pricing-readonly.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);

try {
  const rules = await q(`
    SELECT r.id,
           p.name AS provider,
           r."deliveryType", r."itemType", r."vendorId",
           fl.name AS from_location, fl.level::text AS from_level,
           tl.name AS to_location,   tl.level::text AS to_level,
           r."basePrice", r."perKgCharge", r."fuelSurcharge",
           r."minWeight", r."maxWeight",
           r."codChargeType", r."codChargeValue",
           r."priority", r."isActive", r."validFrom", r."validTo"
    FROM courier_pricing_rules r
    JOIN courier_providers p ON p.id = r."courierProviderId"
    LEFT JOIN locations fl ON fl.id = r."fromLocationId"
    LEFT JOIN locations tl ON tl.id = r."toLocationId"
    ORDER BY p.name, r."priority"`);

  const mappings = await q(`
    SELECT a.id,
           p.name AS provider,
           a.environment::text AS environment,
           l.name AS master_location,
           l.level::text AS master_level,
           a."courierCityName", a."courierZoneName", a."courierAreaName",
           a."courierCityId", a."courierZoneId", a."courierAreaId",
           a."homeDeliveryAvailable", a."pickupAvailable",
           a."isActive", a."legacyUnverified", a."lastSyncedAt"
    FROM courier_serviceable_areas a
    JOIN courier_providers p ON p.id = a."courierProviderId"
    JOIN locations l ON l.id = a."locationId"
    WHERE l.name ILIKE '%gulshan%'
       OR a."courierZoneName" ILIKE '%gulshan%'
       OR a."courierAreaName" ILIKE '%gulshan%'
    ORDER BY p.name, a.environment::text, l.name`);

  const gulshanMaster = await q(`
    SELECT l.id, l.name, l.level::text AS level, l."parent_id",
           par.name AS parent_name, par.level::text AS parent_level,
           l."is_leaf_node"
    FROM locations l
    LEFT JOIN locations par ON par.id = l."parent_id"
    WHERE l.name ILIKE '%gulshan%'
    ORDER BY l.level::text, par.name`);

  console.log("=== courier_pricing_rules (" + rules.length + ") ===");
  console.log(JSON.stringify(rules, null, 2));
  console.log("\n=== Gulshan master locations (" + gulshanMaster.length + ") ===");
  console.log(JSON.stringify(gulshanMaster, null, 2));
  console.log("\n=== Gulshan mappings / serviceable areas (" + mappings.length + ") ===");
  console.log(JSON.stringify(mappings, null, 2));
} finally {
  await prisma.$disconnect();
}
