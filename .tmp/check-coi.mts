import { prisma } from "../src/config/prisma.ts";
const cols = await prisma.$queryRawUnsafe(`SELECT column_name FROM information_schema.columns WHERE table_name='courier_order_items' ORDER BY 1`);
console.log((cols as any[]).map(c=>c.column_name).join(","));
const idx = await prisma.$queryRawUnsafe(`SELECT indexname FROM pg_indexes WHERE tablename='courier_order_items'`);
console.log((idx as any[]).map(i=>i.indexname).join(","));
await prisma.$disconnect();
