// migrate-pos-subscriptions.ts
//
// Maps the legacy POS plan/subscription stack (PosPlan / PosSubscription /
// PosSubscriptionPayment) onto the unified subscription platform. DRY RUN by
// default — nothing is written unless you pass --apply:
//
//   npx tsx src/scripts/migrate-pos-subscriptions.ts                 # dry run
//   npx tsx src/scripts/migrate-pos-subscriptions.ts --apply         # write
//   npx tsx src/scripts/migrate-pos-subscriptions.ts --apply --vendor <id>
//
// Safety:
//   - Additive only. Legacy tables are READ, never altered or deleted, so the
//     full legacy history stays available after the migration.
//   - Idempotent: plans are found by slug `pos-<code>`; a vendor that already
//     has a unified plan is never overwritten; imported payments use a
//     `POSMIG:<legacy payment id>` idempotency key.
//   - Only ACTIVE/SUSPENDED legacy rows with future (or no) expiry are mapped;
//     EXPIRED/CANCELLED rows stay in the legacy tables as history.
//   - A legacy row that cannot be mapped (no plan, missing plan row) is
//     reported and left untouched — the POS gate keeps the legacy path for
//     vendors without a unified plan.
//
// After --apply, review the printed report and the unified plans in Admin →
// Subscriptions before turning POS_SUBSCRIPTION_ENFORCEMENT to "enforce".

import { pathToFileURL } from "node:url";
import { prisma } from "../config/prisma.ts";

type Row = Record<string, any>;
export interface MigrationOptions {
  apply?: boolean;
  /** Migrate one vendor only (the CLI's --vendor). */
  onlyVendor?: string | null;
  log?: (...a: unknown[]) => void;
}
export interface MigrationReport {
  plans: number; plansSkipped: number; vendors: number; vendorsSkipped: number; payments: number;
}

function slugFor(code: string) {
  return `pos-${String(code).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50)}`;
}

async function ensureCycle(db: any, days: number, apply: boolean, log: (...a: unknown[]) => void) {
  const months = Math.max(1, Math.min(12, Math.round(days / 30)));
  const existing = await db.subscriptionCycle.findFirst({ where: { months, isActive: true }, orderBy: { months: "asc" } });
  if (existing) return existing;
  const key = `pos-${days}d`;
  const found = await db.subscriptionCycle.findUnique({ where: { key } });
  if (found) return found;
  log(`create billing cycle ${key} (${months} month${months === 1 ? "" : "s"})`);
  if (!apply) return { id: null, key, months, name: `${days} days` };
  return db.subscriptionCycle.create({ data: { key, name: `${days} days`, months, isActive: true, sortOrder: 90 } });
}

async function ensurePosFeature(db: any, apply: boolean, log: (...a: unknown[]) => void) {
  const feature = await db.subscriptionFeature.findUnique({ where: { key: "pos" } });
  if (feature) return feature;
  log("create feature pos");
  if (!apply) return null;
  return db.subscriptionFeature.create({ data: { key: "pos", name: "POS", description: "Point of sale", category: "Operations", enforced: true, isActive: true, limitDefs: [] } });
}

/**
 * Runs the migration against any Prisma-compatible client (the real one from
 * the CLI, the in-memory fake in tests). Returns the counts it printed.
 */
export async function runPosMigration(db: any, opts: MigrationOptions = {}): Promise<MigrationReport> {
  const apply = Boolean(opts.apply);
  const onlyVendor = opts.onlyVendor ?? null;
  const log = opts.log ?? ((...a: unknown[]) => console.log(apply ? "[apply]" : "[dry-run]", ...a));

  const plans = await db.posPlan.findMany({ orderBy: { sortOrder: "asc" } });
  const feature = await ensurePosFeature(db, apply, log);
  // `planned` marks a dry-run mapping whose rows would be created by --apply.
  const mapping = new Map<string, { packageId: string | null; planned: boolean; cycleId: string | null }>();
  const report: MigrationReport = { plans: 0, plansSkipped: 0, vendors: 0, vendorsSkipped: 0, payments: 0 };

  for (const plan of plans) {
    const slug = slugFor(plan.code);
    const cycle = await ensureCycle(db, plan.durationDays, apply, log);
    let pkg = await db.subscriptionPackage.findUnique({ where: { slug } });
    if (!pkg) {
      log(`create plan "${plan.name}" (${slug}) — ${plan.price} / ${plan.durationDays} days`);
      if (!apply) {
        report.plans++;
        mapping.set(plan.id, { packageId: null, planned: true, cycleId: cycle?.id ?? null });
        continue;
      }
      pkg = await db.subscriptionPackage.create({
        data: {
          name: plan.name, slug, description: plan.description ?? null, status: "PUBLISHED", visibility: "PUBLIC",
          displayOrder: plan.sortOrder ?? 0, createdAt: plan.createdAt, updatedAt: plan.updatedAt,
        },
      });
      report.plans++;
    } else {
      report.plansSkipped++;
    }
    if (!apply) {
      mapping.set(plan.id, { packageId: pkg?.id ?? null, planned: !pkg, cycleId: cycle?.id ?? null });
      continue;
    }
    if (feature) {
      await db.subscriptionPackageFeature.upsert({
        where: { packageId_featureId: { packageId: pkg.id, featureId: feature.id } },
        update: {},
        create: { packageId: pkg.id, featureId: feature.id, enabled: true, config: {} },
      });
    }
    if (cycle?.id) {
      await db.subscriptionPackagePrice.upsert({
        where: { packageId_cycleId: { packageId: pkg.id, cycleId: cycle.id } },
        update: {},
        create: { packageId: pkg.id, cycleId: cycle.id, price: String(plan.price), isActive: true },
      });
    }
    mapping.set(plan.id, { packageId: pkg.id, planned: false, cycleId: cycle?.id ?? null });
  }

  const now = new Date();
  const legacy = await db.posSubscription.findMany({
    where: {
      ...(onlyVendor ? { vendorId: onlyVendor } : {}),
      status: { in: ["ACTIVE", "SUSPENDED"] },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: "asc" },
  });

  for (const sub of legacy) {
    const target = sub.planId ? mapping.get(sub.planId) : null;
    if (!target || (!target.packageId && !target.planned)) {
      log(`skip vendor ${sub.vendorId}: legacy row has no mapped POS plan (left untouched)`);
      report.vendorsSkipped++;
      continue;
    }
    const current = await db.vendorSubscription.findUnique({ where: { vendorId: sub.vendorId } });
    if (current?.packageId) {
      log(`skip vendor ${sub.vendorId}: already has a unified plan`);
      report.vendorsSkipped++;
      continue;
    }
    const source = sub.source === "TRIAL" ? "TRIAL" : sub.source === "PAID" ? "PAID" : "ADMIN";
    log(`migrate vendor ${sub.vendorId}: ${sub.status} until ${sub.expiresAt?.toISOString?.() ?? "open-ended"} (source ${source})`);
    report.vendors++;
    if (!apply) continue;
    await db.$transaction(async (tx: any) => {
      const row = await tx.vendorSubscription.upsert({
        where: { vendorId: sub.vendorId },
        update: {
          packageId: target.packageId, cycleId: target.cycleId, status: sub.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
          source, startedAt: sub.startedAt, expiresAt: sub.expiresAt, isActive: true, suspendedReason: sub.suspendedReason ?? null,
          version: { increment: 1 },
        },
        create: {
          vendorId: sub.vendorId, packageId: target.packageId, cycleId: target.cycleId, status: sub.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
          source, startedAt: sub.startedAt, expiresAt: sub.expiresAt, isActive: true, suspendedReason: sub.suspendedReason ?? null, version: 1,
        },
      });
      await tx.vendorSubscriptionEvent.create({
        data: {
          subscriptionId: row.id, vendorId: sub.vendorId, kind: "MIGRATED",
          before: null, after: { packageId: target.packageId, status: row.status, expiresAt: row.expiresAt },
          reason: `Migrated from legacy POS subscription ${sub.id}`,
        },
      });
      await tx.auditLog.create({
        data: {
          action: "SUBS_MIGRATED_FROM_POS", entity: "VendorSubscription", entityId: row.id,
          oldData: { legacySubscriptionId: sub.id, legacyPlanId: sub.planId }, newData: { packageId: target.packageId, status: row.status, expiresAt: row.expiresAt },
          userId: null,
        },
      });
    });
  }

  // Preserve payment history in the unified ledger as records only — the
  // migrated subscription already carries the current period, so nothing is
  // applied twice.
  const payments = await db.posSubscriptionPayment.findMany({
    where: { status: { in: ["PAID", "REFUNDED"] }, ...(onlyVendor ? { vendorId: onlyVendor } : {}) },
    orderBy: { createdAt: "asc" },
  });
  for (const p of payments) {
    const target = mapping.get(p.planId);
    if (!target?.packageId || !target.cycleId) continue;
    const key = `POSMIG:${p.id}`;
    const exists = await db.subscriptionPayment.findUnique({ where: { idempotencyKey: key } });
    if (exists) continue;
    log(`import payment ${p.tranId} — ${p.amount} (${p.status})`);
    report.payments++;
    if (!apply) continue;
    await db.subscriptionPayment.create({
      data: {
        vendorId: p.vendorId, packageId: target.packageId, cycleId: target.cycleId, amount: String(p.amount), listAmount: String(p.amount),
        currency: p.currency ?? "BDT", status: p.status, method: p.gateway ?? "LEGACY", reference: p.tranId, idempotencyKey: key,
        note: `Imported from legacy POS payment ${p.id}`,
      },
    });
  }

  log(`done — plans created ${report.plans}, plans already present ${report.plansSkipped}, vendors migrated ${report.vendors}, vendors skipped ${report.vendorsSkipped}, payments imported ${report.payments}`);
  if (!apply) log("dry run only — re-run with --apply to write");
  return report;
}

// CLI entry (skipped when the module is imported by a test).
const isCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const argv = process.argv.slice(2);
  const vendorFlag = argv.indexOf("--vendor");
  runPosMigration(prisma as any, {
    apply: argv.includes("--apply"),
    onlyVendor: vendorFlag >= 0 ? argv[vendorFlag + 1] : null,
  })
    .catch((e) => {
      console.error("[migrate-pos-subscriptions] failed:", e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
