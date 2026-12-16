import { prisma } from "../src/config/prisma.ts";
import { payoutService } from "../src/modules/payouts/payout.service.ts";
const v = await prisma.vendor.findFirst({ select: { id: true, storeName: true } });
console.log("vendor:", v);
if (v) {
  try {
    const s = await payoutService().vendorSummary(v.id);
    console.log("summary OK, status:", s.status, "available:", s.available);
  } catch (e: any) {
    console.log("summary FAILED:", e?.message?.slice(0, 300));
  }
}
await prisma.$disconnect();
