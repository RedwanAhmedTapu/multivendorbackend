import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const prod = await p.product.findUnique({ where: { id: "cmul4k4l70007o0rwh94cjo9s" }, select: { id: true, name: true, slug: true, isDeleted: true, approvalStatus: true } });
console.log(JSON.stringify(prod));
await p.$disconnect();
