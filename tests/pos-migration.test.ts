// tests/pos-migration.test.ts
//
// Legacy POS → unified subscription migration (src/scripts/migrate-pos-subscriptions.ts),
// run against the in-memory Prisma fake. Covers the "existing active POS
// subscription is migrated" and "legacy POS cannot bypass" requirements:
// active/suspended rows gain a unified plan, expired rows do not, vendors that
// already have a unified plan are untouched, legacy tables are never written,
// and a second run is a no-op.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeBillingDb } from "./support/fake-billing-db.ts";
import { runPosMigration } from "../src/scripts/migrate-pos-subscriptions.ts";

const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY);

function seed() {
  const past = day(-5);
  const future = day(25);
  const db = createFakeBillingDb({
    posPlan: [{ id: "PP1", code: "MONTHLY", name: "POS Monthly", price: "1500", durationDays: 30, isActive: true, sortOrder: 0, description: null, createdAt: past, updatedAt: past }],
    posSubscription: [
      { id: "PS1", vendorId: "V1", planId: "PP1", status: "ACTIVE", source: "PAID", startedAt: past, expiresAt: future, suspendedReason: null, createdAt: past, updatedAt: past },
      { id: "PS2", vendorId: "V2", planId: "PP1", status: "ACTIVE", source: "PAID", startedAt: past, expiresAt: future, createdAt: past, updatedAt: past },
      { id: "PS3", vendorId: "V3", planId: "PP1", status: "EXPIRED", source: "PAID", startedAt: past, expiresAt: day(-2), createdAt: past, updatedAt: past },
      { id: "PS4", vendorId: "V4", planId: "PP1", status: "SUSPENDED", source: "COMPLIMENTARY", startedAt: past, expiresAt: null, suspendedReason: "chargeback", createdAt: past, updatedAt: past },
    ],
    posSubscriptionPayment: [
      { id: "PMT1", vendorId: "V1", planId: "PP1", amount: "1500", currency: "BDT", status: "PAID", tranId: "TRX1", gateway: "BKASH", createdAt: past, updatedAt: past },
      { id: "PMT2", vendorId: "V1", planId: "PP1", amount: "1500", currency: "BDT", status: "FAILED", tranId: "TRX2", gateway: "BKASH", createdAt: past, updatedAt: past },
    ],
    vendorSubscription: [{ id: "S2", vendorId: "V2", packageId: "EXISTING", status: "ACTIVE", source: "PAID", version: 0 }],
  });
  return { db, future };
}

const quiet = () => {};

test("dry run writes nothing and reports what it would do", async () => {
  const { db } = seed();
  const report = await runPosMigration(db, { log: quiet });
  assert.deepEqual(report, { plans: 1, plansSkipped: 0, vendors: 2, vendorsSkipped: 1, payments: 0 });
  assert.equal((db.tables.subscriptionPackage ?? []).length, 0, "no plan rows in a dry run");
  assert.equal((db.tables.subscriptionFeature ?? []).length, 0, "no feature rows in a dry run");
  assert.equal(db.tables.vendorSubscription.length, 1, "vendor subscriptions untouched");
  assert.equal((db.tables.subscriptionPayment ?? []).length, 0, "no payments in a dry run");
});

test("--apply migrates active/suspended rows, preserves expiry/history, never touches expired or already-migrated vendors", async () => {
  const { db, future } = seed();
  const report = await runPosMigration(db, { apply: true, log: quiet });
  assert.deepEqual(report, { plans: 1, plansSkipped: 0, vendors: 2, vendorsSkipped: 1, payments: 1 });

  const pkg = db.tables.subscriptionPackage[0];
  assert.equal(pkg.slug, "pos-monthly");
  assert.equal(pkg.status, "PUBLISHED");
  const cycle = db.tables.subscriptionCycle[0];
  assert.deepEqual([cycle.key, cycle.months], ["pos-30d", 1]);
  const feature = db.tables.subscriptionFeature[0];
  assert.equal(feature.key, "pos");
  assert.equal(db.tables.subscriptionPackageFeature.length, 1, "plan is linked to the pos feature");
  assert.equal(db.tables.subscriptionPackagePrice.length, 1);
  assert.equal(db.tables.subscriptionPackagePrice[0].price, "1500");

  const sub = (v: string) => db.tables.vendorSubscription.find((s: any) => s.vendorId === v);
  const v1 = sub("V1");
  assert.equal(v1.packageId, pkg.id);
  assert.equal(v1.status, "ACTIVE");
  assert.equal(v1.source, "PAID");
  assert.equal(new Date(v1.expiresAt).getTime(), future.getTime(), "unified expiry matches the legacy expiry");
  const v4 = sub("V4");
  assert.equal(v4.status, "SUSPENDED", "a suspended legacy row stays suspended");
  assert.equal(v4.suspendedReason, "chargeback");
  assert.equal(v4.source, "ADMIN", "COMPLIMENTARY maps to ADMIN");
  assert.equal(v4.expiresAt, null, "open-ended access stays open-ended");

  assert.equal(sub("V2").packageId, "EXISTING", "a vendor that already has a unified plan is never overwritten");
  assert.equal(sub("V3"), undefined, "an EXPIRED legacy row is not migrated");

  const migrated = db.tables.vendorSubscriptionEvent.filter((e: any) => e.kind === "MIGRATED").map((e: any) => e.vendorId).sort();
  assert.deepEqual(migrated, ["V1", "V4"]);
  assert.equal(db.tables.auditLog.filter((a: any) => a.action === "SUBS_MIGRATED_FROM_POS").length, 2);

  const pay = db.tables.subscriptionPayment;
  assert.equal(pay.length, 1, "only PAID/REFUNDED legacy payments are imported");
  assert.equal(pay[0].idempotencyKey, "POSMIG:PMT1");
  assert.equal(pay[0].status, "PAID");
  assert.equal(pay[0].reference, "TRX1");

  // legacy tables are read-only for this script
  assert.equal(db.tables.posSubscription.length, 4);
  assert.equal(db.tables.posSubscriptionPayment.length, 2);
  assert.equal(db.tables.posPlan.length, 1);
});

test("a second --apply is a no-op (plans, subscriptions and payments are not duplicated)", async () => {
  const { db } = seed();
  await runPosMigration(db, { apply: true, log: quiet });
  const before = {
    packages: db.tables.subscriptionPackage.length,
    events: db.tables.vendorSubscriptionEvent.length,
    payments: db.tables.subscriptionPayment.length,
  };
  const report = await runPosMigration(db, { apply: true, log: quiet });
  assert.deepEqual(report, { plans: 0, plansSkipped: 1, vendors: 0, vendorsSkipped: 3, payments: 0 });
  assert.deepEqual(
    { packages: db.tables.subscriptionPackage.length, events: db.tables.vendorSubscriptionEvent.length, payments: db.tables.subscriptionPayment.length },
    before,
  );
});

test("--vendor limits the run to one store", async () => {
  const { db } = seed();
  const report = await runPosMigration(db, { apply: true, onlyVendor: "V4", log: quiet });
  assert.equal(report.vendors, 1);
  const ids = db.tables.vendorSubscription.map((s: any) => s.vendorId).sort();
  assert.deepEqual(ids, ["V2", "V4"]);
});
