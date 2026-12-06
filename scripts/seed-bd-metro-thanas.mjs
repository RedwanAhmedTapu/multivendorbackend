// scripts/seed-bd-metro-thanas.mjs
//
// Seeds the Dhaka metropolitan thanas (police-station thanas) under the seeded
// Dhaka district in the LOCAL development database only.
//
// DATA SOURCES / ATTRIBUTION
//   1) The 19 metro thanas come from "nuhil/bangladesh-geocode"
//      (data/postcodes.json), which carries BBS / UN OCHA data under
//      CC BY-IGO and GeoNames data under CC BY 4.0.
//      https://github.com/nuhil/bangladesh-geocode
//      Filter used: district_id = "47" (Dhaka), distinct `thana` values,
//      excluding the five rural upazilas already seeded by the hierarchy seed.
//   2) "Banani" is absent from that dataset. It is taken from the official
//      Dhaka Metropolitan Police station list:
//      https://dmp.gov.bd/find-your-local-police/  ("Banani Police Station")
//      No other name is added without a source.
//
// Guarantees:
//   - LOCAL ONLY: refuses any database other than 127.0.0.1:55433/finixmart_local.
//   - INSERT-ONLY and idempotent: deterministic ids + SEED-BD-DMP-* external
//     codes, ON CONFLICT DO NOTHING. Existing rows (including the legacy
//     "Gulshan" row with external_code "GUL") are never updated or deleted.
//   - Parent is the seeded Dhaka DISTRICT (SEED-BD-DIS-BD3026); the script
//     verifies it exists and is a DIVISION→DISTRICT pair before writing.
//
// Usage (from multivendorbackend/):
//   node scripts/seed-bd-metro-thanas.mjs

import { PrismaClient, Prisma } from "@prisma/client";

const LOCAL_URL = "postgresql://postgres@127.0.0.1:55433/finixmart_local";
const PARENT_ID = "seed-bd-dis-bd3026"; // seeded Dhaka DISTRICT
const PARENT_CODE = "SEED-BD-DIS-BD3026";

const METRO_THANAS = [
  "Demra",
  "Dhaka Cantt.",
  "Dhanmondi",
  "Gulshan",
  "Jatrabari",
  "Khilgaon",
  "Khilkhet",
  "Lalbag",
  "Mirpur",
  "Mohammadpur",
  "Motijheel",
  "New market",
  "Palton",
  "Ramna",
  "Sabujbag",
  "Sutrapur",
  "Tejgaon",
  "Tejgaon Industrial Area",
  "Uttara",
  "Banani", // DMP official list — not present in the open dataset
];

function assertLocalOnly(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid seed database URL");
  }
  const ok =
    parsed.hostname === "127.0.0.1" &&
    parsed.port === "55433" &&
    parsed.pathname === "/finixmart_local";
  if (!ok) {
    throw new Error(
      `Refusing to seed ${parsed.hostname}:${parsed.port}${parsed.pathname} — this script only writes to 127.0.0.1:55433/finixmart_local`,
    );
  }
}

function slug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildRows() {
  return METRO_THANAS.map((name, i) => {
    const code = `DHK-${String(i + 1).padStart(2, "0")}`;
    return {
      id: `seed-bd-dmp-${code.toLowerCase()}-${slug(name)}`,
      name,
      name_local: null,
      parent_id: PARENT_ID,
      level: "THANA",
      external_code: `SEED-BD-DMP-${code}`,
      is_leaf_node: true,
      sort_order: 100 + i,
    };
  });
}

async function main() {
  const url = process.env.SEED_DATABASE_URL ?? LOCAL_URL;
  assertLocalOnly(url);

  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    const parent = await prisma.$queryRawUnsafe(
      `SELECT "id", "name", "level"::text AS level, "external_code" FROM "locations" WHERE "id" = $1`,
      PARENT_ID,
    );
    if (parent.length !== 1) {
      throw new Error(`Parent ${PARENT_ID} not found — run seed-bd-locations.mjs first`);
    }
    if (parent[0].level !== "DISTRICT" || parent[0].external_code !== PARENT_CODE) {
      throw new Error(
        `Parent ${PARENT_ID} is ${parent[0].level}/${parent[0].external_code}, expected DISTRICT/${PARENT_CODE}`,
      );
    }
    console.log(`Parent: ${parent[0].name} (${parent[0].external_code})`);

    const before = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "locations" WHERE "external_code" LIKE 'SEED-BD-DMP-%'`,
    );
    console.log(`Metro rows before: ${before[0].n}`);

    const rows = buildRows();
    const values = rows.map(
      (r) => Prisma.sql`(${r.id}, ${r.name}, ${r.name_local}, ${r.parent_id}, ${r.level}::"location_level", ${r.external_code}, ${r.is_leaf_node}, ${r.sort_order})`,
    );
    const inserted = await prisma.$executeRaw(
      Prisma.sql`
        INSERT INTO "locations"
          ("id", "name", "name_local", "parent_id", "level", "external_code", "is_leaf_node", "sort_order")
        VALUES ${Prisma.join(values)}
        ON CONFLICT DO NOTHING`,
    );
    console.log(`Metro thanas offered: ${rows.length}, inserted: ${inserted}`);

    const after = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "locations" WHERE "external_code" LIKE 'SEED-BD-DMP-%'`,
    );
    const total = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "locations"`);
    console.log(`Metro rows after: ${after[0].n}`);
    console.log(`locations total: ${total[0].n}`);

    const chain = await prisma.$queryRawUnsafe(
      `SELECT d.name AS division, dis.name AS district, t.name AS thana
         FROM "locations" t
         JOIN "locations" dis ON t."parent_id" = dis."id"
         JOIN "locations" d ON dis."parent_id" = d."id"
        WHERE t."external_code" = 'SEED-BD-DMP-DHK-04'`,
    );
    console.log("sample chain:", JSON.stringify(chain));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
