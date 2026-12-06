// scripts/_tmp-checkout-candidates-readonly.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);

try {
  const carts = await q(`
    SELECT c.id AS cart_id, c."userId",
           u.email, u.role::text AS role,
           count(ci.id)::int AS selected_items
    FROM carts c
    JOIN users u ON u.id = c."userId"
    JOIN cart_items ci ON ci."cartId" = c.id AND ci."isSelected" = true
    GROUP BY 1,2,3,4
    ORDER BY selected_items DESC
    LIMIT 10`);

  const gilshanAddrs = await q(`
    SELECT ua.id AS address_id, ua."userId", u.email,
           l.id AS location_id, l.name AS location_name, l.level::text AS level
    FROM user_addresses ua
    JOIN users u ON u.id = ua."userId"
    JOIN locations l ON l.id = ua."locationId"
    WHERE l.name ILIKE '%gulshan%'
    LIMIT 10`);

  const warehouses = await q(`
    SELECT w.id, w.name, w."vendorId", w."locationId", l.name AS location_name,
           p.id AS pickup_id, cp.name AS provider,
           p.status::text AS status, p."providerStoreId"
    FROM vendor_warehouses w
    LEFT JOIN locations l ON l.id = w."locationId"
    LEFT JOIN warehouse_courier_pickups p ON p."warehouseId" = w.id
    LEFT JOIN courier_providers cp ON cp.id = p."courierProviderId"
    ORDER BY w."vendorId", w.id`);

  console.log("=== carts with selected items ===");
  console.log(JSON.stringify(carts, null, 2));
  console.log("\n=== addresses in Gulshan ===");
  console.log(JSON.stringify(gilshanAddrs, null, 2));
  console.log("\n=== warehouses + pickup mappings ===");
  console.log(JSON.stringify(warehouses, null, 2));
} finally {
  await prisma.$disconnect();
}
