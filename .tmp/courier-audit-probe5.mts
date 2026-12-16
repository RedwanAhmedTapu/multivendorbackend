import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const q = async (sql:string)=>p.$queryRawUnsafe<any[]>(sql);
console.log("order_addresses:", await q(`SELECT COUNT(*)::int n, COUNT("locationId")::int with_loc FROM order_addresses`));
console.log("user_addresses:", await q(`SELECT COUNT(*)::int n, COUNT("locationId")::int with_loc FROM user_addresses`));
console.log("vendor_warehouses:", await q(`SELECT COUNT(*)::int n, COUNT("locationId")::int with_loc FROM vendor_warehouses`));
console.log("courier_orders deliveryLocationId:", await q(`SELECT COUNT(*)::int n, COUNT("deliveryLocationId")::int with_loc FROM courier_orders`));
console.log("price_cache:", await q(`SELECT COUNT(*)::int n FROM courier_price_cache`));
console.log("pricing_rules:", await q(`SELECT COUNT(*)::int n FROM courier_pricing_rules`));
// which locations are actually referenced
console.log("referenced locs:", await q(`
  SELECT l.id, l.name, l.level::text, COUNT(*)::int refs FROM locations l
  WHERE EXISTS (SELECT 1 FROM order_addresses a WHERE a."locationId"=l.id)
     OR EXISTS (SELECT 1 FROM user_addresses a WHERE a."locationId"=l.id)
     OR EXISTS (SELECT 1 FROM vendor_warehouses w WHERE w."locationId"=l.id)
  GROUP BY 1,2,3`));
await p.$disconnect();
