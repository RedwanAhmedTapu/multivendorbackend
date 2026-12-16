import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
// unique constraint check on courier_serviceable_areas
const cons = await p.$queryRawUnsafe<any[]>(`
  SELECT conname, pg_get_constraintdef(oid) def FROM pg_constraint
  WHERE conrelid='courier_serviceable_areas'::regclass AND contype IN ('u','p')`);
console.log("CONSTRAINTS:", JSON.stringify(cons, null, 1));
// dup check
const dups = await p.$queryRawUnsafe<any[]>(`
  SELECT "courierProviderId", environment::text, "courierAreaId", COUNT(*)::int n
  FROM courier_serviceable_areas GROUP BY 1,2,3 HAVING COUNT(*)>1`);
console.log("DUP AREA IDS:", JSON.stringify(dups));
// distinct env+provider mapping counts
const mc = await p.$queryRawUnsafe<any[]>(`
  SELECT cp.name provider, csa.environment::text env, COUNT(*)::int n,
         COUNT(*) FILTER (WHERE csa."isActive")::int active,
         COUNT(*) FILTER (WHERE csa."legacyUnverified")::int legacy
  FROM courier_serviceable_areas csa JOIN courier_providers cp ON cp.id=csa."courierProviderId"
  GROUP BY 1,2 ORDER BY 1,2`);
console.log("MAPPING COUNTS:", JSON.stringify(mc));
// order_addresses / user_addresses / warehouses referencing locations
const deps = await p.$queryRawUnsafe<any[]>(`
  SELECT (SELECT COUNT(*)::int FROM "OrderAddress") orders,
         (SELECT COUNT(*)::int FROM "UserAddress") users,
         (SELECT COUNT(*)::int FROM "VendorWarehouse") warehouses`);
console.log("LOCATION DEPENDENTS:", JSON.stringify(deps));
// do order/user addresses have locationId?
const cols = await p.$queryRawUnsafe<any[]>(`
  SELECT table_name, column_name FROM information_schema.columns
  WHERE column_name='locationId' OR column_name='location_id'`);
console.log("locationId COLS:", JSON.stringify(cols));
await p.$disconnect();
