// scripts/_tmp-gulshan-sql-facts.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);

try {
  const providers = await q(`
    SELECT id, name, "isActive", priority
    FROM courier_providers
    ORDER BY name`);

  const gulshan = await q(`
    SELECT l.id, l.name, l.level::text AS level, l."parent_id",
           par.name AS parent_name, par.level::text AS parent_level,
           l."is_leaf_node"
    FROM locations l
    LEFT JOIN locations par ON par.id = l."parent_id"
    WHERE l.name ILIKE '%gulshan%'
    ORDER BY l.level::text, l.name`);

  const rules = await q(`
    SELECT r.id, p.name AS provider, r."courierProviderId",
           r."fromLocationId", r."toLocationId",
           r."deliveryType", r."itemType", r."vendorId",
           r."basePrice", r."perKgCharge", r."fuelSurcharge",
           r."minWeight", r."maxWeight",
           r."codChargeType", r."codChargeValue",
           r."priority", r."isActive", r."validFrom", r."validTo",
           r."createdAt"
    FROM courier_pricing_rules r
    JOIN courier_providers p ON p.id = r."courierProviderId"
    ORDER BY p.name, r."priority", r."createdAt"`);

  const warehouses = await q(`
    SELECT w.id AS warehouse_id, w.name AS warehouse_name,
           w."vendorId", v."storeName" AS vendor_name,
           w."locationId", l.name AS location_name, l.level::text AS location_level,
           par.name AS parent_name
    FROM vendor_warehouses w
    JOIN vendors v ON v.id = w."vendorId"
    LEFT JOIN locations l ON l.id = w."locationId"
    LEFT JOIN locations par ON par.id = l."parent_id"
    ORDER BY v."storeName", w.name`);

  const pickups = await q(`
    SELECT * FROM warehouse_courier_pickups ORDER BY "warehouseId"`);

  const pickupCols = await q(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_name = 'warehouse_courier_pickups'
    ORDER BY ordinal_position`);

  const ruleCols = await q(`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_name = 'courier_pricing_rules'
    ORDER BY ordinal_position`);

  console.log("=== providers ===");
  console.log(JSON.stringify(providers, null, 2));
  console.log("\n=== gulshan locations ===");
  console.log(JSON.stringify(gulshan, null, 2));
  console.log("\n=== ALL pricing rules (" + rules.length + ") ===");
  console.log(JSON.stringify(rules, null, 2));
  console.log("\n=== warehouses (" + warehouses.length + ") ===");
  console.log(JSON.stringify(warehouses, null, 2));
  console.log("\n=== warehouse_courier_pickups (" + pickups.length + ") ===");
  console.log(JSON.stringify(pickups, null, 2));
  console.log("\n=== warehouse_courier_pickups columns ===");
  console.log(JSON.stringify(pickupCols, null, 2));
  console.log("\n=== courier_pricing_rules columns ===");
  console.log(JSON.stringify(ruleCols, null, 2));
} finally {
  await prisma.$disconnect();
}
