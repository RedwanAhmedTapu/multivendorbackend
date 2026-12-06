// scripts/_tmp-locations-audit.mjs
// READ-ONLY. No writes of any kind. Prints no credentials.
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const q = (sql) => prisma.$queryRawUnsafe(sql);
const out = (label, rows) => {
  console.log(`\n== ${label} ==`);
  console.log(JSON.stringify(rows, null, 2));
};

try {
  out("count by level", await q(`SELECT level::text AS level, count(*)::int AS n FROM locations GROUP BY level ORDER BY level`));
  out("total / seeded", await q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE external_code LIKE 'SEED-BD-%')::int AS seeded FROM locations`));
  out("all rows", await q(`SELECT id, name, level::text AS level, parent_id, external_code, is_leaf_node, sort_order FROM locations ORDER BY level, name`));
  out("duplicate level+name", await q(`SELECT level::text AS level, name, count(*)::int AS n FROM locations GROUP BY level, name HAVING count(*) > 1 ORDER BY n DESC, name`));
  out("duplicate name ignoring level", await q(`SELECT name, count(*)::int AS n, string_agg(level::text, ',' ORDER BY level) AS levels FROM locations GROUP BY name HAVING count(*) > 1 ORDER BY n DESC, name`));
  out("fk columns referencing locations", await q(`
    SELECT t.relname::text AS table_name, a.attname::text AS column_name
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.contype = 'f' AND c.confrelid = 'locations'::regclass AND array_length(c.conkey, 1) = 1
     ORDER BY 1, 2`));

  const refs = [
    ["user_addresses", "locationId"],
    ["order_addresses", "locationId"],
    ["vendor_warehouses", "locationId"],
    ["courier_serviceable_areas", "locationId"],
    ["courier_orders", "deliveryLocationId"],
    ["courier_price_cache", "fromLocationId"],
    ["courier_price_cache", "toLocationId"],
    ["courier_pricing_rules", "fromLocationId"],
    ["courier_pricing_rules", "toLocationId"],
  ];
  const refCounts = [];
  for (const [table, col] of refs) {
    try {
      const r = await q(`SELECT count(*)::int AS n, count(DISTINCT "${col}")::int AS distinct_ids FROM "${table}" WHERE "${col}" IS NOT NULL`);
      refCounts.push({ table, col, ...r[0] });
    } catch (e) {
      refCounts.push({ table, col, error: String(e.message).split("\n")[0] });
    }
  }
  out("reference counts", refCounts);
  out("referenced legacy ids", await q(`
    SELECT 'user_addresses' AS src, count(DISTINCT l.id)::int AS ids FROM locations l JOIN user_addresses u ON u."locationId" = l.id WHERE l.external_code IS NULL
    UNION ALL
    SELECT 'order_addresses', count(DISTINCT l.id)::int FROM locations l JOIN order_addresses o ON o."locationId" = l.id WHERE l.external_code IS NULL
    UNION ALL
    SELECT 'vendor_warehouses', count(DISTINCT l.id)::int FROM locations l JOIN vendor_warehouses w ON w."locationId" = l.id WHERE l.external_code IS NULL`));
  out("thanas compact", await q(`
    SELECT t.name, d.name AS district, t.external_code
      FROM locations t LEFT JOIN locations d ON t.parent_id = d.id
     WHERE t.level = 'THANA' ORDER BY d.name NULLS FIRST, t.name`));
  out("districts compact", await q(`
    SELECT d.name, v.name AS division, d.external_code
      FROM locations d LEFT JOIN locations v ON d.parent_id = v.id
     WHERE d.level = 'DISTRICT' ORDER BY v.name NULLS FIRST, d.name`));
  out("divisions compact", await q(`SELECT name, external_code FROM locations WHERE level = 'DIVISION' ORDER BY name`));
  out("locations columns", await q(`
    SELECT column_name, is_nullable, data_type, column_default
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'locations'
     ORDER BY ordinal_position`));
} finally {
  await prisma.$disconnect();
}
