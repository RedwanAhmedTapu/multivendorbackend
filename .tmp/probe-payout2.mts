import { prisma } from "../src/config/prisma.ts";
try {
  await prisma.payoutCycleSetting.findUnique({ where: { id: "x" } });
} catch (e: any) {
  console.log("FULL ERROR:\n", e.message);
}
await prisma.$disconnect();
