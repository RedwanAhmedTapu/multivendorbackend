// scripts/_tmp-locations-refs.mjs — READ-ONLY
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);
try {
  const rows = await q(`
    SELECT l.id, l.name, l.level::text AS level, l.external_code, x.src, x.n
    FROM locations l
    JOIN (
      SELECT "locationId" AS lid, 'user_addresses' AS src, count(*)::int AS n FROM user_addresses GROUP BY 1
      UNION ALL
      SELECT "locationId", 'order_addresses', count(*)::int FROM order_addresses GROUP BY 1
      UNION ALL
      SELECT "locationId", 'vendor_warehouses', count(*)::int FROM vendor_warehouses GROUP BY 1
      UNION ALL
      SELECT "locationId", 'courier_serviceable_areas', count(*)::int FROM courier_serviceable_areas GROUP BY 1
      UNION ALL
      SELECT "deliveryLocationId", 'courier_orders', count(*)::int FROM courier_orders WHERE "deliveryLocationId" IS NOT NULL GROUP BY 1
      UNION ALL
      SELECT "toLocationId", 'courier_pricing_rules_to', count(*)::int FROM courier_pricing_rules WHERE "toLocationId" IS NOT NULL GROUP BY 1
    ) x ON x.lid = l.id
    ORDER BY x.src, l.name`);
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await prisma.$disconnect();
}
