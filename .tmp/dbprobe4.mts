import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const t = await p.$queryRawUnsafe<any[]>(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename ILIKE '%storage%'`);
console.log(t);
const t2 = await p.$queryRawUnsafe<any[]>(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename ILIKE '%decoration%'`);
console.log(t2);
await p.$disconnect();
