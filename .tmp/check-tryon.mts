import { prisma } from "../src/config/prisma.ts";
const tables = ["try_on_providers","try_on_provider_credentials","category_try_on_configs","product_try_on_assets","user_try_on_photos","try_on_reservations","try_on_renders","try_on_credit_ledger"];
for (const t of tables) {
  try { const c = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS c FROM "${t}"`); console.log(t, "OK"); }
  catch { console.log(t, "MISSING"); }
}
// spot-check a column the migration adds
const col = await prisma.$queryRawUnsafe(`SELECT column_name FROM information_schema.columns WHERE table_name='try_on_providers' AND column_name='deletedAt'`);
console.log("try_on_providers.deletedAt:", col);
await prisma.$disconnect();
