import { prisma } from "./src/config/prisma.ts";
try {
  await prisma.$transaction(async (tx) => {
    const n = await tx.tryOnProvider.count();
    console.log("tx query ok, providers:", n);
    throw new Error("probe-rollback");
  });
} catch (e: any) {
  console.log("tx ended as expected:", e.message?.slice(0, 120));
}
await prisma.$disconnect();
