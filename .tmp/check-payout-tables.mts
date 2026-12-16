import { prisma } from "../src/config/prisma.ts";
for (const t of ["payout_batch_items","payout_reversals","payout_accounts","payout_batches","vendor_payout_accounts"]) {
  try { const c = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS c FROM "${t}"`); console.log(t, "OK", (c as any)[0].c); }
  catch (e: any) { console.log(t, "MISSING", e.message?.match(/relation "([^"]+)"/)?.[1] ?? e.message?.slice(0,80)); }
}
await prisma.$disconnect();
