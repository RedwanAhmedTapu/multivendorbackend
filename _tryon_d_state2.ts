import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const v = await p.vendor.findUnique({ where: { id: "cmiu7fdrq0000h9eafdh98xru" }, select: { id: true, storeName: true, user: { select: { id: true, phone: true, role: true, email: true } } } });
console.log("VENDOR USER:", JSON.stringify(v));
const cat = await p.category.findUnique({ where: { id: "cmuk4nqwk001no054xa2jieo5" }, select: { id: true, name: true, parentId: true } });
console.log("LAPTOPS CAT:", JSON.stringify(cat));
const prodCat = await p.category.findUnique({ where: { id: "cmuk4nrg4002do054extfccn1" }, select: { id: true, name: true, parentId: true } });
console.log("PROD CAT:", JSON.stringify(prodCat));
// walk chain
let cur = prodCat; const chain = [];
while (cur) { chain.push(cur.id + ":" + cur.name); const par = cur.parentId ? await p.category.findUnique({ where: { id: cur.parentId }, select: { id: true, name: true, parentId: true } }) : null; cur = par; }
console.log("CHAIN:", JSON.stringify(chain));
await p.$disconnect();
