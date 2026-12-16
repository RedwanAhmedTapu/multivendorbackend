import { prisma } from "../src/config/prisma.ts";
for (const t of ["try_on_providers","try_on_reservations","try_on_renders","try_on_credit_ledger","user_try_on_photos","product_try_on_assets","category_try_on_configs","try_on_provider_credentials"]) {
  const cols = await prisma.$queryRawUnsafe(`SELECT column_name FROM information_schema.columns WHERE table_name='${t}' ORDER BY 1`);
  console.log(t, (cols as any[]).map(c=>c.column_name).join(","));
}
await prisma.$disconnect();
