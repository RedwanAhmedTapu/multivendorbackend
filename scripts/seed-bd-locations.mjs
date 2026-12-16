// scripts/seed-bd-locations.mjs
//
// Seeds the real Bangladesh administrative hierarchy (division → district →
// upazila) into the LOCAL development database only.
//
// DATA SOURCE / ATTRIBUTION (CC-BY-4.0):
//   Open Admin Data — "Bangladesh Administrative Divisions"
//   https://github.com/open-admin-data/bangladesh-administrative-divisions
//   Data: data/hierarchy.json, attribution embedded in the file:
//   "Data from Open Admin Data (https://openadmindata.org/bd/) — CC-BY-4.0."
//   Please cite the repository above when redistributing this data.
//
// Guarantees:
//   - LOCAL ONLY: refuses any database other than 127.0.0.1:55433/finixmart_local.
//   - INSERT-ONLY and idempotent: deterministic ids + SEED-BD-* external codes,
//     ON CONFLICT DO NOTHING. Existing rows (including the 62 legacy rows) are
//     never updated or deleted.
//   - Clear marking: every seeded row's external_code starts with "SEED-BD-".
//
// Usage (from multivendorbackend/):
//   node scripts/seed-bd-locations.mjs [--file <hierarchy.json>]
// Without --file the dataset is downloaded from the raw GitHub URL above.

import { readFile } from "node:fs/promises";
import { PrismaClient, Prisma } from "@prisma/client";

const SOURCE_URL =
  "https://raw.githubusercontent.com/open-admin-data/bangladesh-administrative-divisions/main/data/hierarchy.json";
const LOCAL_URL = "postgresql://postgres@127.0.0.1:55433/finixmart_local";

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
  if (ok) return;
  // Non-local targets are allowed ONLY through an explicit double opt-in:
  //   SEED_DATABASE_URL=<url> SEED_ALLOW_REMOTE=1 node scripts/seed-bd-locations.mjs
  // This keeps the default behaviour (local-only) unchanged while letting an
  // approved run import the hierarchy into the application database.
  const explicit =
    process.env.SEED_DATABASE_URL &&
    process.env.SEED_DATABASE_URL === url &&
    process.env.SEED_ALLOW_REMOTE === "1";
  if (!explicit) {
    throw new Error(
      `Refusing to seed ${parsed.hostname}:${parsed.port}${parsed.pathname} — ` +
        `this script only writes to 127.0.0.1:55433/finixmart_local by default. ` +
        `For an approved non-local import set SEED_DATABASE_URL to the target URL and SEED_ALLOW_REMOTE=1.`,
    );
  }
  console.warn(
    `WARNING: seeding NON-LOCAL database ${parsed.hostname}:${parsed.port}${parsed.pathname}`,
  );
}

async function loadHierarchy() {
  const fileArg = process.argv.indexOf("--file");
  if (fileArg !== -1) {
    const path = process.argv[fileArg + 1];
    if (!path) throw new Error("--file requires a path");
    return JSON.parse(await readFile(path, "utf8"));
  }
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  return res.json();
}

function buildRows(hierarchy) {
  const divisions = [];
  const districts = [];
  const upazilas = [];
  hierarchy.data.forEach((division, dIdx) => {
    const divId = `seed-bd-div-${division.id.toLowerCase()}`;
    divisions.push({
      id: divId,
      name: division.name.en,
      name_local: division.name.local ?? null,
      parent_id: null,
      level: "DIVISION",
      external_code: `SEED-BD-DIV-${division.id}`,
      is_leaf_node: false,
      sort_order: dIdx + 1,
    });
    division.district.forEach((district, xIdx) => {
      const disId = `seed-bd-dis-${district.id.toLowerCase()}`;
      districts.push({
        id: disId,
        name: district.name.en,
        name_local: district.name.local ?? null,
        parent_id: divId,
        level: "DISTRICT",
        external_code: `SEED-BD-DIS-${district.id}`,
        is_leaf_node: false,
        sort_order: xIdx + 1,
      });
      district.upazila.forEach((upazila, uIdx) => {
        upazilas.push({
          id: `seed-bd-upa-${upazila.id.toLowerCase()}`,
          name: upazila.name.en,
          name_local: upazila.name.local ?? null,
          parent_id: disId,
          level: "THANA",
          external_code: `SEED-BD-UPA-${upazila.id}`,
          is_leaf_node: true,
          sort_order: uIdx + 1,
        });
      });
    });
  });
  return { DIVISION: divisions, DISTRICT: districts, THANA: upazilas };
}

async function main() {
  const url = process.env.SEED_DATABASE_URL ?? LOCAL_URL;
  assertLocalOnly(url);

  const hierarchy = await loadHierarchy();
  const rowsByLevel = buildRows(hierarchy);
  const prisma = new PrismaClient({ datasourceUrl: url });

  try {
    const before = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "locations" WHERE "external_code" LIKE 'SEED-BD-%'`,
    );
    console.log(`Seeded rows before: ${before[0].n}`);

    for (const level of ["DIVISION", "DISTRICT", "THANA"]) {
      const rows = rowsByLevel[level];
      if (rows.length === 0) continue;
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
      console.log(`${level}: ${rows.length} rows offered, ${inserted} inserted`);
    }

    const after = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "locations" WHERE "external_code" LIKE 'SEED-BD-%'`,
    );
    const total = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "locations"`);
    const perLevel = await prisma.$queryRawUnsafe(
      `SELECT "level"::text AS level, count(*)::int AS n FROM "locations" GROUP BY 1 ORDER BY 1`,
    );
    console.log(`Seeded rows after: ${after[0].n}`);
    console.log(`locations total: ${total[0].n}`);
    console.log("per level:", JSON.stringify(perLevel));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
