// Repair dry-run for order cmxap6rgu refund1 — runs against finixmart_migtest ONLY.
// Usage: DATABASE_URL=<copy-url> npx tsx test-refund-repair-copy.ts
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { paymentService } from "./src/services/payment.service";
const prisma = new PrismaClient();
const J = (x: any) => JSON.stringify(x, (k, v) => typeof v === "bigint" ? Number(v) : v);
const REFUND = "cmxapgh5u00bto0p0mbpmcky5";
const ORDER = "cmxap6rgu009bo0p0dxgfk1gy";
const VR = "cmxapgei500blo0p0kmdf9e35";
const V2 = "cmxacd4th000zo0p09u27e45k";
async function snap(tag: string) {
  const vp = await prisma.vendorPayable.findFirst({ where: { vendorId: V2 }, select: { balance: true, totalRefunds: true, totalReversedAmount: true } });
  const rf = await prisma.refund.findUnique({ where: { id: REFUND }, include: { detail: { select: { status: true, sslRefundRefId: true } } } });
  const vr = await prisma.vendorReturn.findUnique({ where: { id: VR }, select: { refundId: true, status: true } });
  const vch = await prisma.voucher.findMany({ where: { voucherType: "RETURN", narration: { contains: ORDER } }, select: { voucherNumber: true, entityType: true, status: true } });
  console.log(tag, J({ vp, refund: rf && { status: rf.status, detail: rf.detail?.status }, vr, vch }));
}
async function main() {
  console.log("DB:", (await prisma.$queryRaw`SELECT current_database() db`) as any);
  await snap("BEFORE");
  const r = await paymentService.processApprovedRefund(REFUND);
  console.log("processApprovedRefund →", J(r));
  await snap("AFTER ");
  // idempotency: run again — must not double-post or double-debit
  try { await paymentService.processApprovedRefund(REFUND); console.log("SECOND RUN: no error (unexpected)"); }
  catch (e: any) { console.log("SECOND RUN rejected:", String(e?.message).slice(0, 120)); }
  await snap("FINAL ");
  await prisma.$disconnect();
}
main().catch(e => { console.error("ERR", String(e?.message ?? e).slice(0, 600)); process.exit(1); });
