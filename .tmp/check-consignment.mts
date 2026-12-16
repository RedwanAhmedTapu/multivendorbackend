import { prisma } from "../src/config/prisma.ts";
const idx = await prisma.$queryRawUnsafe(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='courier_orders' AND (indexname LIKE '%consignment%' OR indexname LIKE '%active_regular%')`);
console.log(idx);
const col = await prisma.$queryRawUnsafe(`SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name='courier_orders' AND column_name='consignmentNo'`);
console.log(col);
await prisma.$disconnect();
