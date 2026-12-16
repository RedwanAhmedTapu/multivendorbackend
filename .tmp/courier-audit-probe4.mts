import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const cols = await p.$queryRawUnsafe<any[]>(`
  SELECT table_name, column_name FROM information_schema.columns
  WHERE column_name ILIKE '%location%'`);
console.log("LOC COLS:", JSON.stringify(cols));
const t = await p.$queryRawUnsafe<any[]>(`
  SELECT table_name FROM information_schema.tables
  WHERE table_name ILIKE '%address%' OR table_name ILIKE '%warehouse%'`);
console.log("TABLES:", JSON.stringify(t));
await p.$disconnect();
