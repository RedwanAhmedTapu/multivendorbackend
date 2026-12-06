// scripts/_tmp-seed-dryrun.mjs
// DRY-RUN ONLY — enforces --dry-run and contains no INSERT/UPDATE/DELETE.
// Counts what the proposed seed would add; performs SELECTs and one dataset read.
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";

const SOURCE_URL =
  "https://raw.githubusercontent.com/open-admin-data/bangladesh-administrative-divisions/main/data/hierarchy.json";

if (!process.argv.includes("--dry-run")) {
  console.error("Refusing to run without --dry-run (this file has no write path).");
  process.exit(2);
}

async function loadHierarchy() {
  const i = process.argv.indexOf("--file");
  if (i !== -1) {
    const p = process.argv[i + 1];
    if (!p) throw new Error("--file requires a path");
    return JSON.parse(await readFile(p, "utf8"));
  }
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  return res.json();
}

function buildRows(hierarchy) {
  const rows = { DIVISION: [], DISTRICT: [], THANA: [] };
  for (const division of hierarchy.data) {
    rows.DIVISION.push({
      name: division.name.en,
      external_code: `SEED-BD-DIV-${division.id}`,
      parent: null,
    });
    for (const district of division.district) {
      rows.DISTRICT.push({
        name: district.name.en,
        external_code: `SEED-BD-DIS-${district.id}`,
        parent: `SEED-BD-DIV-${division.id}`,
      });
      for (const upazila of district.upazila) {
        rows.THANA.push({
          name: upazila.name.en,
          external_code: `SEED-BD-UPA-${upazila.id}`,
          parent: `SEED-BD-DIS-${district.id}`,
        });
      }
    }
  }
  return rows;
}

const prisma = new PrismaClient();
try {
  const hierarchy = await loadHierarchy();
  const planned = buildRows(hierarchy);

  const existing = await prisma.$queryRawUnsafe(
    `SELECT external_code, name, level::text AS level FROM locations`,
  );
  const existingCodes = new Set(existing.map((r) => r.external_code).filter(Boolean));

  const report = {};
  let willInsert = 0;
  for (const level of ["DIVISION", "DISTRICT", "THANA"]) {
    const rows = planned[level];
    const already = rows.filter((r) => existingCodes.has(r.external_code)).length;
    const insert = rows.length - already;
    willInsert += insert;
    const nameDupes = rows.filter((r) =>
      existing.some(
        (e) => e.level === level && e.name.toLowerCase() === r.name.toLowerCase(),
      ),
    );
    report[level] = {
      planned: rows.length,
      alreadyByExternalCode: already,
      wouldInsert: insert,
      nameCollidesWithExisting: nameDupes.map((r) => r.name),
    };
  }

  console.log("planned rows:", JSON.stringify(report, null, 2));
  console.log("total planned:", planned.DIVISION.length + planned.DISTRICT.length + planned.THANA.length);
  console.log("total would insert:", willInsert);
  console.log("locations before:", existing.length);
  console.log("locations after (estimate):", existing.length + willInsert);
  console.log(
    "existing real rows:",
    JSON.stringify(
      existing.filter((r) => r.external_code && !r.external_code.startsWith("SEED-BD-")),
      null,
      2,
    ),
  );
} finally {
  await prisma.$disconnect();
}
