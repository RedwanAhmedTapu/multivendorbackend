import { prisma } from "../src/config/prisma.ts";
const tables = await prisma.$queryRawUnsafe(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name ILIKE '%payout%' ORDER BY 1`);
console.log(tables);
await prisma.$disconnect();
