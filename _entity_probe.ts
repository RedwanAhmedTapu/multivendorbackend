import { prisma } from "./src/config/prisma.ts";
import jwt from "jsonwebtoken";
const SECRET = process.env.ACCESS_TOKEN_SECRET ?? "";
// find vendor users
const vendors = await prisma.user.findMany({
  where: { role: "VENDOR", isActive: true },
  select: { id: true, email: true, vendorId: true, role: true },
  take: 5,
});
console.log("vendor users:", vendors);
const emp = await prisma.user.findMany({
  where: { role: "EMPLOYEE", isActive: true },
  select: { id: true, email: true, vendorId: true, role: true },
  take: 5,
});
console.log("employee users:", emp);
const admins = await prisma.user.findMany({
  where: { role: "ADMIN", isActive: true },
  select: { id: true, email: true, vendorId: true, role: true },
  take: 3,
});
console.log("admin users:", admins);
for (const u of [...vendors.slice(0,2), ...admins.slice(0,1)]) {
  const t = jwt.sign({ id: u.id, role: u.role, vendorId: u.vendorId ?? null, emailorphone: u.email }, SECRET, { expiresIn: "1h" });
  console.log(`TOKEN ${u.role} ${u.email}: ${t}`);
}
await prisma.$disconnect();
