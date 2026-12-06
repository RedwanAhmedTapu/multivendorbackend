// scripts/_tmp-checkout-user-readonly.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);

try {
  const providers = await q(`
    SELECT id, name, "isActive", "isPreferred", "priority"
    FROM courier_providers ORDER BY "priority"`);

  const user = await q(`
    SELECT id, email, role::text AS role, "isActive", "createdAt"
    FROM users WHERE id = 'cmwasl1oj000hkg1riu3c5elj'`);

  const addrs = await q(`
    SELECT ua.id AS address_id, l.id AS location_id, l.name AS location_name,
           l.level::text AS level, par.name AS parent_name
    FROM user_addresses ua
    JOIN locations l ON l.id = ua."locationId"
    LEFT JOIN locations par ON par.id = l."parent_id"
    WHERE ua."userId" = 'cmwasl1oj000hkg1riu3c5elj'
    ORDER BY l.name`);

  const items = await q(`
    SELECT ci.id AS cart_item_id, ci."variantId", ci.quantity, ci.price,
           ci."isSelected", p."vendorId", p.name AS product_name
    FROM cart_items ci
    JOIN carts c ON c.id = ci."cartId"
    JOIN product_variants pv ON pv.id = ci."variantId"
    JOIN products p ON p.id = pv."productId"
    WHERE c."userId" = 'cmwasl1oj000hkg1riu3c5elj'
    ORDER BY ci."isSelected" DESC`);

  const pickups = await q(`SELECT count(*)::int AS n FROM warehouse_courier_pickups`);

  console.log(JSON.stringify({ providers, user, addrs, items, pickups }, null, 2));
} finally {
  await prisma.$disconnect();
}
