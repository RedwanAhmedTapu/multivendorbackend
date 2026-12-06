// seed-subscription-features.ts
//
// One-time (idempotent) creation of the canonical plan features so a fresh
// deploy has something to attach to plans. Run MANUALLY — it is not called on
// server start:
//
//   npx tsx src/seed-subscription-features.ts
//
// Existing rows are NEVER updated: whatever the admin tuned (labels, limits,
// enforced switch) stays. A missing row is created with `enforced: true` and
// no limits (unlimited) — add quotas in Admin → Subscriptions → Features.
//
// The email and SMS providers are not vendor-facing services in this codebase
// yet. Their feature rows exist so plans can gate them today and the eventual
// vendor endpoint only has to mount requireFeature("email_service" /
// "sms_service") — the entitlement contract is already live.

import { pathToFileURL } from "node:url";
import { prisma } from "./config/prisma.ts";

export const CANONICAL_FEATURES = [
  { key: "pos", name: "POS", description: "Point of sale, refunds and shift reports.", category: "Operations", sortOrder: 10 },
  { key: "accounting", name: "Accounting", description: "Chart of accounts, vouchers and financial reports.", category: "Finance", sortOrder: 20 },
  { key: "email_service", name: "Email Service", description: "Send email campaigns to customers.", category: "Marketing", sortOrder: 30 },
  { key: "sms_service", name: "SMS Service", description: "Send SMS campaigns to customers.", category: "Marketing", sortOrder: 40 },
  { key: "virtual_try_on", name: "Virtual Try-On", description: "Let shoppers preview products on themselves.", category: "Storefront", sortOrder: 50 },
] as const;

/** Creates any missing canonical feature. Never updates an existing row. */
export async function seedFeatures(db: any = prisma as any) {
  let created = 0;
  for (const f of CANONICAL_FEATURES) {
    const existing = await db.subscriptionFeature.findUnique({ where: { key: f.key }, select: { id: true } });
    if (existing) continue;
    await db.subscriptionFeature.create({
      data: { key: f.key, name: f.name, description: f.description, category: f.category, sortOrder: f.sortOrder, enforced: true, isActive: true, limitDefs: [] },
    });
    created++;
  }
  return { created, total: CANONICAL_FEATURES.length };
}

const isCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  seedFeatures()
    .then(({ created, total }) => console.log(`[seed-subscription-features] ${created} feature(s) created, ${total - created} already present.`))
    .catch((e) => {
      console.error("[seed-subscription-features] failed:", e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
