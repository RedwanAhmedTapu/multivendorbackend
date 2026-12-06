import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const rows = await p.$queryRawUnsafe<any[]>(`
  SELECT id, vendorId, fileKey, r2Url, "productId", "variantId", "isActive"
  FROM storage_files ORDER BY "createdAt" DESC LIMIT 5
`).catch(async (e:any) => { console.log('raw fail:', e.message); return []; });
console.log(rows);
const prod = await p.productImage.findMany({ where:{ url:{ contains:'vendors/cmiu7fdrq0000h9eafdh98xru' } }, select:{ id:true, productId:true, url:true }, take:5 });
console.log('productImage refs:', prod.length, prod);
await p.$disconnect();
