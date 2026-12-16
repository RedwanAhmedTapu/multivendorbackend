import { storagePurchaseService } from "../src/modules/vendor-storage/storage-purchase.service.ts";
import { prisma } from "../src/config/prisma.ts";
const v = await prisma.vendor.findFirst({ select: { id: true } });
const o = await storagePurchaseService.storageOverview(v!.id);
console.log("plans:", o.plans.length, "purchases:", o.purchases.length, "usage:", !!o.usage);
await prisma.$disconnect();
