import { prisma } from "../src/config/prisma.ts";
try {
  const c = await prisma.$queryRaw`SELECT COUNT(*)::int AS c FROM vendor_storage_purchases`;
  console.log("vendor_storage_purchases OK", c);
} catch (e: any) { console.log("vendor_storage_purchases MISSING:", e.message?.slice(0,120)); }
try {
  const u = await prisma.vendorStorageUsage.count();
  console.log("vendorStorageUsage rows:", u);
} catch (e: any) { console.log("usage err:", e.message?.slice(0,120)); }
await prisma.$disconnect();
