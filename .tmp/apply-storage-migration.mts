import { readFileSync } from "node:fs";
import { prisma } from "../src/config/prisma.ts";
const sql = readFileSync("prisma/migrations/20261216000000_vendor_storage_purchases/migration.sql", "utf8");
const statements = sql
  .split(";")
  .map((s) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim())
  .filter(Boolean);
for (const st of statements) {
  await prisma.$executeRawUnsafe(st);
  console.log("applied:", st.slice(0, 60).replace(/\s+/g, " "));
}
const c = await prisma.$queryRaw`SELECT COUNT(*)::int AS c FROM vendor_storage_purchases`;
console.log("vendor_storage_purchases OK", c);
await prisma.$disconnect();
