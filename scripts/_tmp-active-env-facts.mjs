// scripts/_tmp-active-env-facts.mjs — READ-ONLY (SELECT only)
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);

const cols = async (t) =>
  q(`SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns WHERE table_name = '${t}' ORDER BY ordinal_position`);

try {
  for (const t of ["platform_settings", "audit_logs", "courier_orders", "orders"]) {
    console.log("=== COLUMNS " + t + " ===");
    console.log(JSON.stringify((await cols(t)).map((c) => c.column_name)));
  }

  const tables = await q(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND (table_name ILIKE '%connection%' OR table_name ILIKE '%sync%' OR table_name ILIKE '%audit%')
    ORDER BY table_name`);
  console.log("=== TABLES(conn/sync/audit) ===");
  console.log(JSON.stringify(tables.map((r) => r.table_name)));

  console.log("=== platform_settings rows (courier.*) ===");
  console.log(JSON.stringify(await q(`SELECT * FROM platform_settings WHERE key LIKE 'courier.%'`)));

  console.log("=== order counts ===");
  console.log(JSON.stringify(await q(`
    SELECT
      (SELECT count(*) FROM orders)::int AS orders_total,
      (SELECT count(*) FROM orders WHERE status::text NOT IN ('CANCELLED','CANCELED','RETURNED','REFUNDED'))::int AS orders_non_cancelled,
      (SELECT count(*) FROM courier_orders)::int AS courier_orders_total`)));
} finally {
  await prisma.$disconnect();
}
