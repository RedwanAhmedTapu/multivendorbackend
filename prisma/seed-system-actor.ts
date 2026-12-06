// prisma/seed-system-actor.ts
//
// Seeds the single system identity used for auto-created payout batches and
// internal ledger postings. Idempotent: safe to run repeatedly.
//
//   DATABASE_URL=<disposable-db> npx tsx prisma/seed-system-actor.ts
//
// The password is an explicit non-login sentinel (not a bcrypt hash), so the
// account cannot authenticate; it exists only as an audit/actor reference.

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const SYSTEM_EMAIL = "payout-system@finixmart.local";

async function main() {
  const existing = await prisma.user.findFirst({ where: { isSystemActor: true } });

  if (existing) {
    if (existing.email !== SYSTEM_EMAIL) {
      throw new Error(
        `A different system actor already exists (${existing.id}); refusing to create a second one.`
      );
    }
    console.log(`system actor already present: ${existing.id}`);
    return;
  }

  const user = await prisma.user.upsert({
    where: { email: SYSTEM_EMAIL },
    update: { isSystemActor: true, role: "ADMIN", isActive: true, isVerified: true },
    create: {
      name: "Payout System Actor",
      email: SYSTEM_EMAIL,
      password: "!system-actor-no-login",
      role: "ADMIN",
      isActive: true,
      isVerified: true,
      isSystemActor: true,
    },
    select: { id: true, email: true },
  });

  console.log(`system actor seeded: ${user.id} (${user.email})`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
