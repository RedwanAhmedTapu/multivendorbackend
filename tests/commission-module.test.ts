// tests/commission-module.test.ts
//
// Stage 1–5 commission contracts, DB-free (in-memory Prisma delegates):
// percent unit + single fraction conversion, six-level resolution priority,
// ancestor fallback, missing-global throw, vendor-wide create/update,
// append-only history, Excel dry-run statuses, re-upload history, bulk delta
// clamping and badge override priority.
//
//   npx tsx --test tests/commission-module.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installCommissionFakeDb, seedCommissionBase } from "./support/commission-fake-db.ts";
import {
  assertPercent,
  clampPercent,
  CommissionConfigError,
  percentToFraction,
  resolveCommissionBreakdown,
  resolveCommissionRateDecimal,
  resolveCommissionRateFraction,
  resolveVendorCommissionPercent,
  resolveVendorCommissionPercentsBulk,
  roundPercent,
} from "../src/modules/commission/commission-rate.service.ts";
import {
  applyBulkCommission,
  applyExcel,
  getExcelTemplate,
  previewExcel,
  setVendorCommission,
} from "../src/modules/commission/commission.service.ts";

let fake: ReturnType<typeof installCommissionFakeDb>;
let db: any;

beforeEach(() => {
  fake = installCommissionFakeDb();
  db = fake.db;
  seedCommissionBase(db);
});

afterEach(() => {
  fake.restore();
});

const categoryRate = (categoryId: string, rate: number) => {
  db.categoryCommission.rows.push({ id: `CC_${categoryId}`, categoryId, rate, note: null, createdAt: new Date(), updatedAt: new Date() });
};

test("percent helpers: 2dp half-up, 0–100 guard, one percent→fraction conversion", () => {
  assert.equal(roundPercent(12.345), 12.35);
  assert.equal(roundPercent(12.344), 12.34);
  assert.equal(assertPercent("33.33"), 33.33);
  assert.equal(percentToFraction(12.5), 0.125);
  assert.equal(percentToFraction(7), 0.07);
  assert.equal(clampPercent(105), 100);
  assert.equal(clampPercent(-1), 0);
  assert.throws(() => assertPercent(101), CommissionConfigError);
  assert.throws(() => assertPercent("abc"), CommissionConfigError);
});

test("resolution priority: GLOBAL → CATEGORY (ancestor) → BADGE discount → BADGE_CATEGORY discount → VENDOR → VENDOR_CATEGORY", async () => {
  // 1. GLOBAL_DEFAULT
  let resolved = await resolveVendorCommissionPercent("V2", "SMART");
  assert.equal(resolved.source, "GLOBAL_DEFAULT");
  assert.equal(resolved.rate, 10);

  // 2. CATEGORY via nearest ancestor (PHONES rate inherited by SMART)
  categoryRate("PHONES", 12);
  resolved = await resolveVendorCommissionPercent("V2", "SMART");
  assert.equal(resolved.source, "CATEGORY");
  assert.equal(resolved.rate, 12);

  // 3. BADGE: V1 is assigned to B1 (5-point discount off the category base)
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "BADGE");
  assert.equal(resolved.rate, 7);
  assert.equal(resolved.badgeId, "B1");
  assert.equal(resolved.breakdown?.baseRate, 12);
  assert.equal(resolved.breakdown?.badgeDiscount?.points, 5);

  // 4. BADGE_CATEGORY: a category override discount replaces the badge default
  db.badgeCategoryOverride.rows.push({
    id: "BO1",
    ruleId: "BR1",
    categoryId: "SMART",
    rate: 0,
    discountType: "FIXED_POINTS",
    discountValue: 2,
    createdAt: new Date(),
  });
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "BADGE_CATEGORY");
  assert.equal(resolved.rate, 10);

  // 5. VENDOR relative adjustment applies on top of the discounted base
  await setVendorCommission({ vendorId: "V1", mode: "DELTA_POINTS", value: 2 });
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "VENDOR");
  assert.equal(resolved.rate, 12);
  assert.deepEqual(resolved.adjustment, { mode: "DELTA_POINTS", value: 2 });

  // 6. VENDOR fixed vendor-wide rate wins over the adjustment
  await setVendorCommission({ vendorId: "V1", rate: 20 });
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "VENDOR");
  assert.equal(resolved.rate, 20);
  assert.equal(await db.vendorCommissionAdjustment.count(), 0, "fixed vendor-wide rate supersedes the adjustment");

  // 7. VENDOR_CATEGORY wins over everything
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 22 });
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "VENDOR_CATEGORY");
  assert.equal(resolved.rate, 22);
  // ...and does not leak to another category
  resolved = await resolveVendorCommissionPercent("V1", "FEATURE");
  assert.equal(resolved.source, "VENDOR");
  assert.equal(resolved.rate, 20);
});

test("badge discount types: FIXED_POINTS subtract points, PERCENT subtracts a share of the base", async () => {
  categoryRate("SMART", 20);
  const rule = db.badgeCommissionRule.rows.find((r: any) => r.id === "BR1");

  // 5 points off 20 → 15
  let resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.rate, 15);

  // 25% of 20 = 5 points → 15
  rule.discountType = "PERCENT";
  rule.discountValue = 25;
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.rate, 15);
  assert.equal(resolved.breakdown?.badgeDiscount?.points, 5);

  // The same percentage scales with a different base.
  rule.discountValue = 10;
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.rate, 18);
});

test("badge discount floors at 0 and never goes negative", async () => {
  categoryRate("SMART", 3);
  db.badgeCommissionRule.rows.find((r: any) => r.id === "BR1").discountValue = 50;
  const resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.rate, 0);
  assert.equal(resolved.source, "BADGE");
  assert.equal(resolved.breakdown?.afterBadge, 0);
});

test("badge discount stays below a vendor+category override and the breakdown explains the chain", async () => {
  categoryRate("PHONES", 12);
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 4 });
  const resolved = await resolveCommissionBreakdown("V1", "SMART");
  assert.equal(resolved.source, "VENDOR_CATEGORY");
  assert.equal(resolved.rate, 4);
  assert.equal(resolved.breakdown?.baseRate, 12);
  assert.equal(resolved.breakdown?.badgeDiscount?.points, 5);
  assert.equal(resolved.breakdown?.vendorOverride?.rate, 4);
});

test("fraction and Decimal contracts both come from the same percent resolution", async () => {
  categoryRate("SMART", 12.5);
  const fraction = await resolveCommissionRateFraction("V2", "SMART");
  assert.equal(fraction.rate, 0.125);
  const decimal = await resolveCommissionRateDecimal("V2", "SMART");
  assert.equal(decimal.rate.toString(), "0.125");
  assert.equal(decimal.percent, 12.5);
});

test("missing global default throws instead of silently returning 0%", async () => {
  db.platformSettings.rows.splice(0, db.platformSettings.rows.length);
  await assert.rejects(resolveVendorCommissionPercent("V2", "SMART"), (error: any) => {
    assert.ok(error instanceof CommissionConfigError);
    assert.match(error.message, /commission_default_rate/);
    return true;
  });
});

test("vendor-wide rate creates once, updates in place and appends history", async () => {
  await setVendorCommission({ vendorId: "V1", rate: 12.5, note: "first" });
  await setVendorCommission({ vendorId: "V1", rate: 15, note: "second" });

  const rows = db.vendorCommission.rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rate, 15);
  assert.equal(rows[0].categoryId, null);
  assert.equal(db.vendor.rows.find((v: any) => v.id === "V1").currentCommissionRate, 15);

  const history = db.commissionRateHistory.rows;
  assert.equal(history.length, 2);
  assert.equal(history[0].newRate, 12.5, "append-only: the first row is never rewritten");
  assert.equal(history[1].oldRate, 12.5);
  assert.equal(history[1].newRate, 15);
  assert.equal(db.auditLog.rows.filter((a: any) => a.action === "COMMISSION_RATE_CHANGE").length, 2);
});

test("Excel dry-run classifies every row without writing", async () => {
  categoryRate("SMART", 11);
  const preview = await previewExcel({
    rows: [
      { path: "Electronics > Phones > Smartphones", rate: 13 }, // OK
      { path: "Electronics > Phones > Smartphones", rate: "13" }, // UNCHANGED (11? no, 13 duplicate path) — duplicate handled first
    ],
    applyToDescendants: false,
  });
  assert.equal(preview.rows[0].status, "OK");
  assert.equal(preview.rows[1].status, "DUPLICATE");
  assert.equal(db.commissionRateHistory.rows.length, 0, "dry-run must not write history");
  assert.equal(db.categoryCommission.rows.find((r: any) => r.categoryId === "SMART").rate, 11);
});

test("Excel dry-run: unchanged, not found, ambiguous, not leaf, invalid", async () => {
  categoryRate("SMART", 11);
  const preview = await previewExcel({
    rows: [
      { path: "Electronics > Phones > Smartphones", rate: 11 }, // UNCHANGED
      { path: "Nope > Nothing", rate: 5 }, // NOT_FOUND
      { path: "Electronics > Phones", rate: 12 }, // AMBIGUOUS (two siblings named Phones)
      { path: "Electronics", rate: 12 }, // NOT_LEAF
      { path: "Electronics > Phones > Feature Phones", rate: 120 }, // INVALID
    ],
    applyToDescendants: false,
  });
  assert.deepEqual(
    preview.rows.map((r) => r.status),
    ["UNCHANGED", "NOT_FOUND", "AMBIGUOUS", "NOT_LEAF", "INVALID"],
  );
});

test("blank Commission % is skipped, never applied as 0%", async () => {
  categoryRate("SMART", 11);
  const preview = await previewExcel({ rows: [{ path: "Electronics > Phones > Smartphones", rate: "" }] });
  assert.equal(preview.rows[0].status, "SKIPPED");

  const applied = await applyExcel({ rows: [{ path: "Electronics > Phones > Smartphones", rate: "   " }] });
  assert.equal(applied.applied, 0);
  assert.equal(db.categoryCommission.rows.find((r: any) => r.categoryId === "SMART").rate, 11);
  assert.equal(db.commissionRateHistory.rows.length, 0);
});

test("Excel apply to all leaf descendants, then re-upload updates current and keeps history", async () => {
  const parentPreview = await previewExcel({ rows: [{ path: "Home > Kitchen", rate: 14 }], applyToDescendants: true });
  assert.equal(parentPreview.rows[0].status, "OK");

  const first = await applyExcel({ rows: [{ path: "Home > Kitchen", rate: 14 }], applyToDescendants: true });
  assert.equal(first.applied, 2, "both leaf descendants under Kitchen");
  assert.equal(db.commissionRateHistory.rows.length, 2);

  const second = await applyExcel({
    rows: [
      { path: "Home > Kitchen > Cookware", rate: 16 },
      { path: "Home > Kitchen > Appliances", rate: 16 },
    ],
  });
  assert.equal(second.applied, 2);
  const current = db.categoryCommission.rows.find((r: any) => r.categoryId === "COOKWARE");
  assert.equal(current.rate, 16, "re-upload updates the current row");
  assert.equal(db.categoryCommission.rows.filter((r: any) => r.categoryId === "COOKWARE").length, 1, "no duplicate current rows");
  assert.equal(
    db.commissionRateHistory.rows.filter((r: any) => r.categoryId === "COOKWARE").length,
    2,
    "history keeps both changes",
  );
});

test("bulk delta clamps to 0–100 and records BULK history in one batch", async () => {
  const up = await applyBulkCommission({ vendorIds: ["V1", "V2"], target: "ALL", mode: "DELTA_POINTS", value: 95 });
  assert.equal(up.updated, 2);
  assert.equal((await resolveVendorCommissionPercent("V1", null)).rate, 100);
  assert.equal((await resolveVendorCommissionPercent("V2", null)).rate, 100);

  const down = await applyBulkCommission({ vendorIds: ["V1", "V2"], target: "ALL", mode: "DELTA_POINTS", value: -95 });
  assert.equal(down.updated, 2);
  assert.equal((await resolveVendorCommissionPercent("V1", null)).rate, 0);
  assert.equal((await resolveVendorCommissionPercent("V2", null)).rate, 0);

  const bulk = db.commissionRateHistory.rows.filter((r: any) => r.source === "BULK");
  assert.equal(bulk.length, 4);
  assert.equal(new Set(bulk.map((r: any) => r.batchId)).size, 2, "one batchId per apply call");
});

test("badge category override discount beats the badge default but loses to a vendor override", async () => {
  db.badgeCategoryOverride.rows.push({
    id: "BO2",
    ruleId: "BR1",
    categoryId: "SMART",
    rate: 0,
    discountType: "FIXED_POINTS",
    discountValue: 9,
    createdAt: new Date(),
  });
  // Global 10 - 9 = 1
  let resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "BADGE_CATEGORY");
  assert.equal(resolved.rate, 1);

  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 7 });
  resolved = await resolveVendorCommissionPercent("V1", "SMART");
  assert.equal(resolved.source, "VENDOR_CATEGORY");
  assert.equal(resolved.rate, 7);
});

test("bulk vendor resolution matches the single-vendor resolver", async () => {
  await setVendorCommission({ vendorId: "V2", rate: 12.5 });
  db.vendorCommissionAdjustment.rows.push({
    id: "ADJ1",
    vendorId: "V1",
    mode: "DELTA_POINTS",
    value: -3,
    note: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const bulk = await resolveVendorCommissionPercentsBulk(["V1", "V2"]);
  const singleV1 = await resolveVendorCommissionPercent("V1", null);
  const singleV2 = await resolveVendorCommissionPercent("V2", null);

  assert.deepEqual(bulk.rates.get("V1"), singleV1);
  assert.deepEqual(bulk.rates.get("V2"), singleV2);
  assert.equal(bulk.rates.get("V1")!.rate, 2, "global 10 minus a 5-point badge discount, then a -3 adjustment");
  assert.equal(bulk.rates.get("V2")!.rate, 12.5);
  assert.equal(bulk.globalDefault, 10);
});

test("excel template reads ancestor inheritance without reloading the tree", async () => {
  categoryRate("KITCHEN", 17);
  const template = await getExcelTemplate();
  const cookware = template.rows.find((row) => row.path === "Home > Kitchen > Cookware")!;
  const smartphone = template.rows.find((row) => row.path === "Electronics > Phones > Smartphones")!;
  assert.equal(cookware.currentRate, 17);
  assert.equal(cookware.inherited, true);
  assert.equal(smartphone.currentRate, 10, "falls back to the global default");
  assert.equal(template.globalDefault, 10);
});
