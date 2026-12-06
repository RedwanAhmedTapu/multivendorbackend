import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const rows = await p.$queryRawUnsafe<any[]>(`SELECT id, "vendorId", "fileKey", "r2Url", "productId", "variantId", "isActive" FROM "StorageFile" ORDER BY "createdAt" DESC LIMIT 4`);
console.log(rows);
const usage = await p.$queryRawUnsafe<any[]>(`SELECT "vendorId", "totalUsedBytes", "totalFiles", "imageFiles" FROM vendor_storage_usage`);
console.log(usage);
await p.$disconnect();
