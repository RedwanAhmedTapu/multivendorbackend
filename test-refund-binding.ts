// Refund↔goods binding tests (fix A). Run: npx tsx test-refund-binding.ts
import "dotenv/config";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { previewReturnSettlement } from "./src/services/order-accounting.service";
const prisma = new PrismaClient();
const API = "http://localhost:5599/api";
const J = (x: any) => JSON.stringify(x, (k, v) => typeof v === "bigint" ? Number(v) : v);
async function main() {
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" } });
  const at = jwt.sign({ id: admin!.id, role: "ADMIN", emailorphone: admin!.email ?? admin!.phone }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: "1h" });
  const ORDER = "cmxap6rgu009bo0p0dxgfk1gy";
  const VR = "cmxapgei500blo0p0kmdf9e35";

  // T1: settlement preview for the confirmed return (2 units)
  const prev = await previewReturnSettlement(VR);
  console.log("T1 preview", J({ productBase: prev.productBase, productVat: prev.productVat, commissionBase: prev.commissionBase, commissionVat: prev.commissionVat, settlement: prev.settlement }));

  // T2: non-goodwill refund must be rejected (return already claimed / amount != settlement)
  const r2 = await fetch(`${API}/admin-orders/${ORDER}/refund`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${at}` }, body: JSON.stringify({ amount: 2100, reason: "[TEST] binding check", refundType: "FULL_REFUND" }) });
  console.log("T2 non-goodwill", r2.status, (await r2.text()).slice(0, 300));

  // T3: goodwill refund of 100 must succeed without touching returns/vendor
  const vpBefore = await prisma.vendorPayable.findFirst({ where: { vendorId: "cmxacd4th000zo0p09u27e45k" }, select: { balance: true } });
  const r3 = await fetch(`${API}/admin-orders/${ORDER}/refund`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${at}` }, body: JSON.stringify({ amount: 100, reason: "[TEST] goodwill binding", refundType: "PARTIAL_REFUND", isGoodwill: true }) });
  console.log("T3 goodwill", r3.status, (await r3.text()).slice(0, 300));
  const vpAfter = await prisma.vendorPayable.findFirst({ where: { vendorId: "cmxacd4th000zo0p09u27e45k" }, select: { balance: true } });
  console.log("T3 vp", J({ before: vpBefore?.balance, after: vpAfter?.balance }));
  const vr = await prisma.vendorReturn.findUnique({ where: { id: VR }, select: { refundId: true } });
  console.log("T3 return still claimed by refund1:", vr?.refundId === "cmxapgh5u00bto0p0mbpmcky5");
  await prisma.$disconnect();
}
main().catch(e => { console.error(String(e).slice(0, 500)); process.exit(1); });
