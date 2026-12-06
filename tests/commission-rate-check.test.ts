// tests/commission-rate-check.test.ts
//
// Admin Rate Checker endpoint (GET /api/admin/commission/vendors/:id/rate-check):
// winning/losing rule chain per category, standard vs final rate, summary
// counts, payBy precedence, badge validity (inactive badge / disabled rule /
// expired assignment), vendor-wide fixed clearing the adjustment, and parity
// with `resolveCommissionRateForLine` for every leaf category and scenario.
//
//   npx tsx --test tests/commission-rate-check.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installCommissionFakeDb, seedCommissionBase } from "./support/commission-fake-db.ts";
import {
  CommissionConfigError,
  resolveVendorCommissionPercent,
  roundPercent,
} from "../src/modules/commission/commission-rate.service.ts";
import {
  getBadgeRateCheck,
  getVendorRateCheck,
  setVendorCommission,
} from "../src/modules/commission/commission.service.ts";
import { CommissionController } from "../src/controllers/commission.controller.ts";
import { resolveCommissionRateForLine } from "../src/services/admin.order.service.ts";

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

const LEAVES = ["SMART", "FEATURE", "DUP_PHONES", "COOKWARE", "APPLIANCE"];

const categoryRate = (categoryId: string, rate: number) => {
  db.categoryCommission.rows.push({
    id: `CC_${categoryId}`,
    categoryId,
    rate,
    note: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
};

const addOverride = (categoryId: string, discountValue: number, discountType = "FIXED_POINTS") => {
  db.badgeCategoryOverride.rows.push({
    id: `BO_${categoryId}`,
    ruleId: "BR1",
    categoryId,
    rate: 0,
    discountType,
    discountValue,
    createdAt: new Date(),
  });
};

const addVendor = (id: string) => {
  db.vendor.rows.push({
    id,
    storeName: `Store ${id}`,
    email: `${id.toLowerCase()}@example.com`,
    status: "ACTIVE",
    currentCommissionRate: 0,
    createdAt: new Date(),
  });
};

function rowOf(result: { rows: any[] }, categoryId: string) {
  const row = result.rows.find((candidate) => candidate.categoryId === categoryId);
  assert.ok(row, `expected a row for ${categoryId}`);
  return row;
}

const chainOf = (row: any) => row.chain.map((entry: any) => [entry.kind, entry.state, entry.rate]);

/** Endpoint final rate + winner must match the production per-line resolver. */
async function assertParity(vendorId: string) {
  const result = await getVendorRateCheck(vendorId, { limit: 100 });
  const byId = new Map(result.rows.map((row) => [row.categoryId, row]));
  assert.equal(result.rows.length, LEAVES.length, `every leaf category is listed for ${vendorId}`);
  for (const categoryId of LEAVES) {
    const row = byId.get(categoryId);
    assert.ok(row, `row for ${vendorId}/${categoryId}`);
    const line = await resolveCommissionRateForLine(vendorId, categoryId);
    const expectedRate = roundPercent(Number(line.rate.toString()) * 100);
    assert.equal(row.finalRate, expectedRate, `finalRate ${vendorId}/${categoryId}`);
    assert.equal(row.winner, line.source, `winner ${vendorId}/${categoryId}`);
  }
}

/* ── chain shape per winning level ───────────────────────────────────────── */

test("chain: VENDOR_CATEGORY wins; vendor-wide, badge and base are all beaten", async () => {
  categoryRate("SMART", 12);
  await setVendorCommission({ vendorId: "V1", rate: 20 });
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 4 });

  const result = await getVendorRateCheck("V1");
  const row = rowOf(result, "SMART");
  assert.equal(row.finalRate, 4);
  assert.equal(row.winner, "VENDOR_CATEGORY");
  assert.equal(row.standardRate, 12);
  assert.equal(row.delta, -8);
  assert.equal(row.adjustmentNote, null);
  assert.deepEqual(chainOf(row), [
    ["VENDOR_CATEGORY", "WON", 4],
    ["VENDOR", "BEATEN", 20],
    ["BADGE", "BEATEN", 7],
    ["BASE", "BEATEN", 12],
  ]);
  assert.equal(result.summary.payBy, "VENDOR_WIDE");
});

test("chain: vendor-wide fixed wins over the badge; badge and base are beaten", async () => {
  categoryRate("SMART", 12);
  await setVendorCommission({ vendorId: "V1", rate: 8 });

  const result = await getVendorRateCheck("V1");
  const row = rowOf(result, "SMART");
  assert.equal(row.winner, "VENDOR");
  assert.equal(row.finalRate, 8);
  assert.deepEqual(chainOf(row), [
    ["VENDOR", "WON", 8],
    ["BADGE", "BEATEN", 7],
    ["BASE", "BEATEN", 12],
  ]);

  // A category without its own rate falls back to the global default base.
  assert.deepEqual(chainOf(rowOf(result, "FEATURE")), [
    ["VENDOR", "WON", 8],
    ["BADGE", "BEATEN", 5],
    ["BASE", "BEATEN", 10],
  ]);
});

test("chain: a badge special override wins over the badge default (base is INPUT)", async () => {
  categoryRate("SMART", 12);
  addOverride("SMART", 2);

  const result = await getVendorRateCheck("V1");
  const special = rowOf(result, "SMART");
  assert.equal(special.winner, "BADGE_CATEGORY");
  assert.equal(special.finalRate, 10);
  assert.deepEqual(chainOf(special), [
    ["BADGE", "WON", 10],
    ["BASE", "INPUT", 12],
  ]);
  assert.match(special.chain[0].label, /special for this category/);

  const normal = rowOf(result, "FEATURE");
  assert.equal(normal.winner, "BADGE");
  assert.equal(normal.finalRate, 5);
  assert.deepEqual(chainOf(normal), [
    ["BADGE", "WON", 5],
    ["BASE", "INPUT", 10],
  ]);
  assert.equal(result.summary.payBy, "BADGE");
  assert.equal(result.summary.badgeName, "Gold Vendor");
});

test("chain: a badge discounts the inherited category rate, not the global default", async () => {
  categoryRate("PHONES", 20);

  const row = rowOf(await getVendorRateCheck("V1"), "SMART");
  assert.equal(row.winner, "BADGE");
  assert.equal(row.standardRate, 20);
  assert.equal(row.finalRate, 15);
  assert.deepEqual(chainOf(row), [
    ["BADGE", "WON", 15],
    ["BASE", "INPUT", 20],
  ]);
});

test("chain: global default is the only surviving step", async () => {
  const result = await getVendorRateCheck("V2");
  const row = rowOf(result, "SMART");
  assert.equal(row.winner, "GLOBAL_DEFAULT");
  assert.equal(row.standardRate, 10);
  assert.equal(row.finalRate, 10);
  assert.equal(row.delta, 0);
  assert.deepEqual(chainOf(row), [["BASE", "WON", 10]]);
  assert.equal(row.chain[0].label, "Global default rate");
  assert.equal(result.summary.payBy, "STANDARD");
  assert.equal(result.summary.badgeName, null);
  assert.ok(result.summary.detail.length > 0);
});

test("chain: a discount larger than the rate floors the final rate at 0", async () => {
  categoryRate("SMART", 3);
  db.badgeCommissionRule.rows.find((rule: any) => rule.id === "BR1").discountValue = 50;

  const row = rowOf(await getVendorRateCheck("V1"), "SMART");
  assert.equal(row.finalRate, 0);
  assert.equal(row.delta, -3);
  assert.deepEqual(chainOf(row), [
    ["BADGE", "WON", 0],
    ["BASE", "INPUT", 3],
  ]);
});

test("chain: a vendor adjustment wins on top of the badge; both are INPUT and the note matches", async () => {
  categoryRate("SMART", 12);
  addOverride("SMART", 2);
  await setVendorCommission({ vendorId: "V1", mode: "DELTA_POINTS", value: 3 });

  const row = rowOf(await getVendorRateCheck("V1"), "SMART");
  assert.equal(row.winner, "VENDOR");
  assert.equal(row.finalRate, 13);
  // Pre-adjustment rate (badge special 10%) vs standard (12%) = -2; adjustment is reported separately.
  assert.equal(row.delta, -2);
  assert.equal(row.adjustmentNote, "+3 pts");
  assert.deepEqual(chainOf(row), [
    ["VENDOR", "WON", 13],
    ["BADGE", "INPUT", 10],
    ["BASE", "INPUT", 12],
  ]);
});

/* ── deltas, counts, filters and pagination ──────────────────────────────── */

test("delta up/down/same and summary counts cover all matching rows before pagination", async () => {
  categoryRate("SMART", 12);
  categoryRate("DUP_PHONES", 7);
  categoryRate("COOKWARE", 20);
  categoryRate("APPLIANCE", 10);
  categoryRate("FEATURE", 4);
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 20 }); // +8
  await setVendorCommission({ vendorId: "V1", categoryId: "DUP_PHONES", rate: 7 }); // 0
  await setVendorCommission({ vendorId: "V1", categoryId: "COOKWARE", rate: 15 }); // -5
  await setVendorCommission({ vendorId: "V1", categoryId: "APPLIANCE", rate: 5 }); // -5
  // FEATURE: badge 5 points off a 4% base floors to 0 → -4

  const result = await getVendorRateCheck("V1");
  assert.equal(result.total, 5);
  assert.deepEqual(
    [result.summary.lower, result.summary.higher, result.summary.same],
    [3, 1, 1],
  );
  assert.equal(rowOf(result, "SMART").delta, 8);
  assert.equal(rowOf(result, "DUP_PHONES").delta, 0);
  assert.equal(rowOf(result, "COOKWARE").delta, -5);
  assert.equal(rowOf(result, "FEATURE").delta, -4);
  assert.equal(result.summary.payBy, "VENDOR_SPECIFIC");

  const phones = await getVendorRateCheck("V1", { search: "phones" });
  assert.equal(phones.total, 3);
  assert.deepEqual(
    [phones.summary.lower, phones.summary.higher, phones.summary.same],
    [1, 1, 1],
  );

  const onlyDifferent = await getVendorRateCheck("V1", { onlyDifferent: true, page: 1, limit: 2 });
  assert.equal(onlyDifferent.total, 4, "the unchanged row is filtered out");
  assert.equal(onlyDifferent.rows.length, 2);
  assert.deepEqual(
    [onlyDifferent.summary.lower, onlyDifferent.summary.higher, onlyDifferent.summary.same],
    [3, 1, 1],
  );
  const page2 = await getVendorRateCheck("V1", { onlyDifferent: true, page: 2, limit: 2 });
  assert.equal(page2.rows.length, 2);
  const page1Ids = new Set(onlyDifferent.rows.map((row) => row.categoryId));
  for (const row of page2.rows) assert.ok(!page1Ids.has(row.categoryId), "pages do not overlap");

  const capped = await getVendorRateCheck("V1", { limit: 500 });
  assert.equal(capped.limit, 100, "limit is capped at 100");
});

/* ── vendor-wide fixed vs adjustment ─────────────────────────────────────── */

test("setting a vendor-wide fixed rate clears the relative adjustment", async () => {
  categoryRate("SMART", 12);
  await setVendorCommission({ vendorId: "V1", mode: "DELTA_POINTS", value: 2 });
  assert.equal(db.vendorCommissionAdjustment.rows.length, 1);

  await setVendorCommission({ vendorId: "V1", rate: 20 });
  assert.equal(db.vendorCommissionAdjustment.rows.length, 0, "fixed rate supersedes the adjustment");

  const row = rowOf(await getVendorRateCheck("V1"), "SMART");
  assert.equal(row.finalRate, 20);
  assert.equal(row.winner, "VENDOR");
  assert.equal(row.adjustmentNote, null);
  assert.deepEqual(chainOf(row), [
    ["VENDOR", "WON", 20],
    ["BADGE", "BEATEN", 7],
    ["BASE", "BEATEN", 12],
  ]);
});

/* ── badge validity must match the production resolver ───────────────────── */

test("an inactive badge is ignored by the checker (same as the resolver)", async () => {
  categoryRate("SMART", 12);
  db.vendorBadge.rows.find((badge: any) => badge.id === "B1").isActive = false;

  const result = await getVendorRateCheck("V1");
  const row = rowOf(result, "SMART");
  assert.equal(row.winner, "CATEGORY");
  assert.equal(row.finalRate, 12);
  assert.deepEqual(chainOf(row), [["BASE", "WON", 12]]);
  assert.equal(result.summary.badgeName, null);
  assert.equal(result.summary.payBy, "STANDARD");
  assert.equal((await resolveVendorCommissionPercent("V1", "SMART")).rate, 12);
});

test("a disabled badge rule is ignored by the checker (same as the resolver)", async () => {
  categoryRate("SMART", 12);
  db.badgeCommissionRule.rows.find((rule: any) => rule.id === "BR1").isActive = false;

  const result = await getVendorRateCheck("V1");
  const row = rowOf(result, "SMART");
  assert.equal(row.winner, "CATEGORY");
  assert.equal(row.finalRate, 12);
  assert.deepEqual(chainOf(row), [["BASE", "WON", 12]]);
  assert.equal(result.summary.payBy, "STANDARD");
  assert.equal((await resolveVendorCommissionPercent("V1", "SMART")).rate, 12);
});

test("an expired badge assignment is ignored by the checker (same as the resolver)", async () => {
  categoryRate("SMART", 12);
  db.vendorBadgeAssignment.rows.find((assignment: any) => assignment.id === "BA1").validTo = new Date("2020-01-01T00:00:00Z");

  const result = await getVendorRateCheck("V1");
  const row = rowOf(result, "SMART");
  assert.equal(row.winner, "CATEGORY");
  assert.equal(row.finalRate, 12);
  assert.equal(result.summary.badgeName, null);
  assert.equal((await resolveVendorCommissionPercent("V1", "SMART")).rate, 12);
});

test("a badge assignment that has not started yet is ignored too", async () => {
  categoryRate("SMART", 12);
  db.vendorBadgeAssignment.rows.find((assignment: any) => assignment.id === "BA1").validFrom = new Date("2030-01-01T00:00:00Z");

  const row = rowOf(await getVendorRateCheck("V1"), "SMART");
  assert.equal(row.winner, "CATEGORY");
  assert.equal(row.finalRate, 12);
  assert.equal((await resolveVendorCommissionPercent("V1", "SMART")).rate, 12);
});

/* ── payBy precedence ────────────────────────────────────────────────────── */

test("payBy follows vendor-wide → vendor-specific → badge → standard", async () => {
  const standard = await getVendorRateCheck("V2");
  assert.equal(standard.summary.payBy, "STANDARD");

  const badge = await getVendorRateCheck("V1");
  assert.equal(badge.summary.payBy, "BADGE");
  assert.equal(badge.summary.badgeName, "Gold Vendor");
  assert.match(badge.summary.detail, /Gold Vendor/);

  await setVendorCommission({ vendorId: "V2", categoryId: "SMART", rate: 9 });
  const specific = await getVendorRateCheck("V2");
  assert.equal(specific.summary.payBy, "VENDOR_SPECIFIC");
  assert.match(specific.summary.detail, /1 category/);

  await setVendorCommission({ vendorId: "V2", rate: 11 });
  const wide = await getVendorRateCheck("V2");
  assert.equal(wide.summary.payBy, "VENDOR_WIDE");
  assert.match(wide.summary.detail, /11%/);
});

/* ── errors ──────────────────────────────────────────────────────────────── */

test("an unknown vendor is rejected", async () => {
  await assert.rejects(getVendorRateCheck("NOPE"), (error: any) => {
    assert.ok(error instanceof CommissionConfigError);
    assert.match(error.message, /Vendor not found/);
    return true;
  });
});

/* ── parity with the per-line resolver, every leaf × every scenario ──────── */

test("finalRate matches resolveCommissionRateForLine for every leaf category in every scenario", async () => {
  // 1. global default only
  await assertParity("V2");

  // 2. badge default
  await assertParity("V1");

  // 3. badge special override
  addOverride("SMART", 2);
  await assertParity("V1");

  // 4. vendor + category overrides (V1 also has a badge, so it is beaten there)
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 22 });
  await setVendorCommission({ vendorId: "V2", categoryId: "COOKWARE", rate: 6 });
  await assertParity("V1");
  await assertParity("V2");

  // 5. vendor adjustment on a fresh vendor
  addVendor("V3");
  await assertParity("V3");
  await setVendorCommission({ vendorId: "V3", mode: "DELTA_PERCENT", value: 10 });
  await assertParity("V3");

  // 6. vendor-wide fixed rate (also clears any adjustment)
  await setVendorCommission({ vendorId: "V1", rate: 17 });
  await setVendorCommission({ vendorId: "V2", rate: 9 });
  await assertParity("V1");
  await assertParity("V2");
});

/* ── adjustment counts, new filters, and badge rate-check endpoint ───────── */

test("adjustment-only vendor keeps finalRate with adjustment, reports 0 lower/higher, and sets summary.adjustment", async () => {
  categoryRate("SMART", 12);
  await setVendorCommission({ vendorId: "V2", mode: "DELTA_PERCENT", value: 2 });

  const result = await getVendorRateCheck("V2");
  assert.deepEqual(result.summary.adjustment, { mode: "DELTA_PERCENT", value: 2 });
  assert.equal(result.summary.lower, 0);
  assert.equal(result.summary.higher, 0);
  assert.equal(result.summary.same, LEAVES.length);

  const smart = rowOf(result, "SMART");
  assert.equal(smart.standardRate, 12);
  assert.equal(smart.finalRate, 12.24);
  assert.equal(smart.delta, 0);
  assert.equal(smart.adjustmentNote, "+2% of the base");
  await assertParity("V2");

  // Clearing adjustment via vendor-wide fixed rate clears summary.adjustment.
  await setVendorCommission({ vendorId: "V2", rate: 9 });
  const cleared = await getVendorRateCheck("V2");
  assert.equal(cleared.summary.adjustment, null);
});

test("vendor rule and change filters narrow rows while summary counts stay scoped to search + rule", async () => {
  categoryRate("SMART", 12);
  categoryRate("FEATURE", 10);
  categoryRate("COOKWARE", 15);
  await setVendorCommission({ vendorId: "V1", categoryId: "SMART", rate: 20 }); // VENDOR_CATEGORY, higher (+8)
  await setVendorCommission({ vendorId: "V1", categoryId: "FEATURE", rate: 10 }); // VENDOR_CATEGORY, same (0)
  // COOKWARE, DUP_PHONES, APPLIANCE -> BADGE (-5), lower

  const lowerOnly = await getVendorRateCheck("V1", { change: "lower" });
  assert.equal(lowerOnly.total, 3);
  assert.ok(lowerOnly.rows.every((r) => r.delta < 0));
  assert.deepEqual(
    [lowerOnly.summary.lower, lowerOnly.summary.higher, lowerOnly.summary.same],
    [3, 1, 1],
  );

  const vendorCat = await getVendorRateCheck("V1", { rule: "VENDOR_CATEGORY" });
  assert.equal(vendorCat.total, 2);
  assert.deepEqual(
    [vendorCat.summary.lower, vendorCat.summary.higher, vendorCat.summary.same],
    [0, 1, 1],
  );

  const vendorCatHigher = await getVendorRateCheck("V1", { rule: "VENDOR_CATEGORY", change: "higher" });
  assert.equal(vendorCatHigher.total, 1);
  assert.equal(vendorCatHigher.rows[0].categoryId, "SMART");
  assert.deepEqual(
    [vendorCatHigher.summary.lower, vendorCatHigher.summary.higher, vendorCatHigher.summary.same],
    [0, 1, 1],
  );
});

test("badge rate-check matches a vendor holding only that active badge across every leaf category", async () => {
  categoryRate("SMART", 12);
  categoryRate("PHONES", 20); // FEATURE inherits 20
  categoryRate("COOKWARE", 3); // floors at 0 with -5 discount
  addOverride("SMART", 2); // badge special override

  // V1 holds only B1 with no vendor rates/adjustments
  const vendorRes = await getVendorRateCheck("V1", { limit: 100 });
  const badgeRes = await getBadgeRateCheck("B1", { limit: 100 });

  assert.equal(badgeRes.summary.payBy, "BADGE");
  assert.equal(badgeRes.summary.adjustment, null);
  assert.equal(badgeRes.badge.isActive, true);
  assert.equal(badgeRes.badge.hasRule, true);
  assert.equal(badgeRes.rule?.isActive, true);
  assert.equal(badgeRes.rows.length, LEAVES.length);

  assert.deepEqual(
    badgeRes.rows.map((r) => ({
      categoryId: r.categoryId,
      categoryPath: r.categoryPath,
      standardRate: r.standardRate,
      finalRate: r.finalRate,
      delta: r.delta,
      adjustmentNote: r.adjustmentNote,
      winner: r.winner,
      chain: r.chain,
    })),
    vendorRes.rows,
  );
  assert.equal(rowOf(badgeRes, "SMART").winner, "BADGE_CATEGORY");
  assert.equal(rowOf(badgeRes, "SMART").finalRate, 10);
  assert.equal(rowOf(badgeRes, "COOKWARE").finalRate, 0);
});

test("badge rate-check handles inactive badge, disabled rule, no rule, filters, and expired vendor comparison", async () => {
  categoryRate("SMART", 12);

  // Inactive badge still returns rows with flags; discount not applied.
  db.vendorBadge.rows.find((b: any) => b.id === "B1").isActive = false;
  const inactiveBadge = await getBadgeRateCheck("B1");
  assert.equal(inactiveBadge.badge.isActive, false);
  assert.equal(inactiveBadge.rule?.isActive, true);
  assert.equal(rowOf(inactiveBadge, "SMART").finalRate, 12);
  assert.equal(rowOf(inactiveBadge, "SMART").winner, "CATEGORY");

  // Disabled rule still returns rows with flags; discount not applied.
  db.vendorBadge.rows.find((b: any) => b.id === "B1").isActive = true;
  db.badgeCommissionRule.rows.find((r: any) => r.id === "BR1").isActive = false;
  const disabledRule = await getBadgeRateCheck("B1");
  assert.equal(disabledRule.badge.isActive, true);
  assert.equal(disabledRule.rule?.isActive, false);
  assert.equal(rowOf(disabledRule, "SMART").finalRate, 12);
  assert.equal(rowOf(disabledRule, "SMART").winner, "CATEGORY");

  // Re-enable rule and verify rule/change filters on badge endpoint.
  db.badgeCommissionRule.rows.find((r: any) => r.id === "BR1").isActive = true;
  addOverride("SMART", 0); // 0 discount falls back to CATEGORY
  const filteredBadge = await getBadgeRateCheck("B1", { rule: "BADGE", change: "lower" });
  assert.equal(filteredBadge.summary.lower, 4);
  assert.equal(filteredBadge.summary.same, 0);
  assert.equal(filteredBadge.total, 4);

  // Badge with no rule returns 200 shape with empty rows and hasRule=false.
  db.vendorBadge.rows.push({ id: "B_EMPTY", name: "No Rule Badge", priority: 0, isActive: true, createdAt: new Date() });
  const emptyRule = await getBadgeRateCheck("B_EMPTY");
  assert.equal(emptyRule.badge.hasRule, false);
  assert.equal(emptyRule.rule, null);
  assert.deepEqual(emptyRule.rows, []);
  assert.equal(emptyRule.total, 0);
});

test("badge rate-check controller validates unknown badge (404) and query params (400)", async () => {
  const controller = new CommissionController();
  const callBadge = async (badgeId: string, query: Record<string, unknown> = {}) => {
    const res: any = { statusCode: 200, body: undefined };
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.body = body;
      return res;
    };
    await controller.rateCheckBadge({ params: { badgeId }, query } as any, res);
    return res;
  };

  const notFound = await callBadge("NO_SUCH_BADGE");
  assert.equal(notFound.statusCode, 404);

  const badPage = await callBadge("B1", { page: "0" });
  assert.equal(badPage.statusCode, 400);

  const badLimit = await callBadge("B1", { limit: "101" });
  assert.equal(badLimit.statusCode, 400);

  const badRule = await callBadge("B1", { rule: "BOGUS" });
  assert.equal(badRule.statusCode, 400);

  const badChange = await callBadge("B1", { change: "bogus" });
  assert.equal(badChange.statusCode, 400);

  const ok = await callBadge("B1", { page: "1", limit: "2" });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.data.rows.length, 2);
});