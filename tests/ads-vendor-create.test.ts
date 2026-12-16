// tests/ads-vendor-create.test.ts
//
// DB-free regression tests for vendorCreateAd — the flow behind
// POST /api/ads/vendor that produced the ad_campaigns_money_chk violation
// for STORE + FIXED_DURATION campaigns.
//
// Covers:
//   - STORE + FIXED_DURATION (the reported failure): zero CPC money fields
//     are valid for fixed-duration billing; destination resolves to the
//     advertiser's own storefront.
//   - PRODUCT + FIXED_DURATION and PRODUCT + CPC happy paths.
//   - Destination ownership: foreign product rejected, own-store enforced,
//     unknown campaign-page slug rejected.
//   - CPC money validation and invalid date windows → friendly 400s.
//
// Run: npx tsx --test tests/ads-vendor-create.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../src/config/prisma.ts";
import { vendorCreateAd } from "../src/modules/ads/ads.service.ts";

type Row = Record<string, any>;

async function withStubs<T>(stubs: [object, string, any][], fn: () => Promise<T>): Promise<T> {
  const restores: (() => void)[] = [];
  try {
    for (const [o, k, v] of stubs) {
      const orig = (o as any)[k];
      (o as any)[k] = v;
      restores.push(() => ((o as any)[k] = orig));
    }
    return await fn();
  } finally {
    for (const r of restores.reverse()) r();
  }
}

const VENDOR = "vendor-1";

const PLACEMENT_STORE = { placement: "HOME_FEATURED_STORES", label: "Featured stores", adTypes: ["STORE"], isActive: true, allowExternalUrl: false };
const PLACEMENT_PRODUCT = { placement: "HOME_SPONSORED_PRODUCTS", label: "Sponsored products", adTypes: ["PRODUCT"], isActive: true, allowExternalUrl: false };
const PKG_7D = { id: "pkg-7d", name: "7 days", durationDays: 7, price: "500", adTypes: [], placements: [], isActive: true };

function baseStubs(overrides: {
  placement?: any;
  pkg?: any;
  ownedCount?: number;
  cpcConfig?: any;
  campaignPage?: any;
  created?: Row[];
} = {}) {
  const created: Row[] = overrides.created ?? [];
  const stubs: [object, string, any][] = [
    [prisma.adPlacementConfig, "findUnique", async () => overrides.placement ?? PLACEMENT_STORE],
    [prisma.adPackage, "findUnique", async () => overrides.pkg ?? null],
    [prisma.product, "count", async () => overrides.ownedCount ?? 0],
    [prisma.setting, "findUnique", async () => ({ value: overrides.cpcConfig ?? {} })],
    [prisma.campaignPage, "findFirst", async () => overrides.campaignPage ?? null],
    [prisma.user, "findMany", async () => []],
    [prisma.employee, "findMany", async () => []],
    [
      prisma,
      "$transaction",
      async (fn: any) =>
        fn({
          adCampaign: {
            create: async ({ data }: Row) => {
              created.push(data);
              return { id: "ad-1", ...data };
            },
          },
        }),
    ],
  ];
  return { stubs, created };
}

test("STORE + FIXED_DURATION creates with zero CPC fields and own-store destination", async () => {
  const { stubs, created } = baseStubs({ placement: PLACEMENT_STORE, pkg: PKG_7D });
  await withStubs(stubs, async () => {
    const ad = await vendorCreateAd(VENDOR, {
      name: "Store spotlight",
      type: "STORE",
      billingModel: "FIXED_DURATION",
      placement: "HOME_FEATURED_STORES",
      packageId: "pkg-7d",
    });
    assert.equal(ad.id, "ad-1");
  });
  assert.equal(created.length, 1);
  const data = created[0];
  // These zeros are exactly what ad_campaigns_money_chk used to reject —
  // the relaxed constraint now scopes the CPC legs to CPC campaigns only.
  assert.equal(Number(data.dailyBudget), 0);
  assert.equal(Number(data.bidCpc), 0);
  assert.equal(data.billingModel, "FIXED_DURATION");
  assert.equal(data.status, "PENDING_REVIEW");
  // Store ads always resolve to the advertiser's own storefront.
  assert.equal(data.destinationType, "STORE");
  assert.equal(data.destinationId, VENDOR);
  // endAt = startAt + package duration — required by the date leg of the check.
  assert.ok(data.endAt instanceof Date);
  assert.ok(data.endAt.getTime() > data.startAt.getTime());
});

test("STORE + FIXED_DURATION ignores a foreign store destinationId", async () => {
  const { stubs, created } = baseStubs({ placement: PLACEMENT_STORE, pkg: PKG_7D });
  await withStubs(stubs, async () => {
    await vendorCreateAd(VENDOR, {
      name: "Store spotlight",
      type: "STORE",
      billingModel: "FIXED_DURATION",
      placement: "HOME_FEATURED_STORES",
      packageId: "pkg-7d",
      destinationType: "STORE",
      destinationId: "someone-elses-store",
    });
  });
  assert.equal(created[0].destinationId, VENDOR);
});

test("PRODUCT + FIXED_DURATION succeeds for owned products", async () => {
  const { stubs, created } = baseStubs({
    placement: PLACEMENT_PRODUCT,
    pkg: PKG_7D,
    ownedCount: 1,
  });
  await withStubs(stubs, async () => {
    await vendorCreateAd(VENDOR, {
      name: "Product push",
      type: "PRODUCT",
      billingModel: "FIXED_DURATION",
      placement: "HOME_SPONSORED_PRODUCTS",
      packageId: "pkg-7d",
      productIds: ["prod-1"],
    });
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].type, "PRODUCT");
  assert.equal(Number(created[0].bidCpc), 0);
});

test("PRODUCT + CPC succeeds with positive money fields", async () => {
  const { stubs, created } = baseStubs({
    placement: PLACEMENT_PRODUCT,
    ownedCount: 1,
    cpcConfig: { minCpc: 5, maxCpc: 500, defaultDailyBudget: 500 },
  });
  await withStubs(stubs, async () => {
    await vendorCreateAd(VENDOR, {
      name: "CPC push",
      type: "PRODUCT",
      billingModel: "CPC",
      placement: "HOME_SPONSORED_PRODUCTS",
      productIds: ["prod-1"],
      bidCpc: 10,
      dailyBudget: 300,
    });
  });
  assert.equal(created.length, 1);
  assert.equal(Number(created[0].bidCpc), 10);
  assert.equal(Number(created[0].dailyBudget), 300);
});

test("PRODUCT destination owned by another vendor is rejected", async () => {
  const { stubs, created } = baseStubs({ placement: PLACEMENT_PRODUCT, ownedCount: 0 });
  await assert.rejects(
    () =>
      withStubs(stubs, () =>
        vendorCreateAd(VENDOR, {
          name: "Sneaky",
          type: "PRODUCT",
          billingModel: "FIXED_DURATION",
          placement: "HOME_SPONSORED_PRODUCTS",
          packageId: "pkg-7d",
          productIds: ["prod-1"],
          destinationType: "PRODUCT",
          destinationId: "prod-foreign",
        }),
      ),
    (e: any) => e?.status === 403,
  );
  assert.equal(created.length, 0);
});

test("CAMPAIGN_PAGE destination must reference an existing page slug", async () => {
  const { stubs } = baseStubs({ placement: PLACEMENT_PRODUCT, pkg: PKG_7D, ownedCount: 1, campaignPage: null });
  await assert.rejects(
    () =>
      withStubs(stubs, () =>
        vendorCreateAd(VENDOR, {
          name: "Page link",
          type: "PRODUCT",
          billingModel: "FIXED_DURATION",
          placement: "HOME_SPONSORED_PRODUCTS",
          packageId: "pkg-7d",
          productIds: ["prod-1"],
          destinationType: "CAMPAIGN_PAGE",
          destinationId: "no-such-page",
        }),
      ),
    (e: any) => e?.status === 400 && /campaign page/i.test(e?.message ?? ""),
  );
});

test("FIXED_DURATION without a package is rejected before touching the DB write", async () => {
  const { stubs, created } = baseStubs({ placement: PLACEMENT_STORE });
  await assert.rejects(
    () =>
      withStubs(stubs, () =>
        vendorCreateAd(VENDOR, {
          name: "No package",
          type: "STORE",
          billingModel: "FIXED_DURATION",
          placement: "HOME_FEATURED_STORES",
        }),
      ),
    (e: any) => e?.status === 400,
  );
  assert.equal(created.length, 0);
});

test("CPC with zero daily budget is rejected", async () => {
  const { stubs, created } = baseStubs({
    placement: PLACEMENT_PRODUCT,
    ownedCount: 1,
    cpcConfig: { minCpc: 5, maxCpc: 500, defaultDailyBudget: 500 },
  });
  await assert.rejects(
    () =>
      withStubs(stubs, () =>
        vendorCreateAd(VENDOR, {
          name: "No budget",
          type: "PRODUCT",
          billingModel: "CPC",
          placement: "HOME_SPONSORED_PRODUCTS",
          productIds: ["prod-1"],
          bidCpc: 10,
          dailyBudget: 0,
        }),
      ),
    (e: any) => e?.status === 400,
  );
  assert.equal(created.length, 0);
});

test("endAt before startAt is rejected with a friendly 400", async () => {
  const { stubs, created } = baseStubs({
    placement: PLACEMENT_PRODUCT,
    ownedCount: 1,
    cpcConfig: { minCpc: 5, maxCpc: 500, defaultDailyBudget: 500 },
  });
  await assert.rejects(
    () =>
      withStubs(stubs, () =>
        vendorCreateAd(VENDOR, {
          name: "Bad dates",
          type: "PRODUCT",
          billingModel: "CPC",
          placement: "HOME_SPONSORED_PRODUCTS",
          productIds: ["prod-1"],
          bidCpc: 10,
          dailyBudget: 300,
          startAt: "2030-01-10T00:00:00Z",
          endAt: "2030-01-01T00:00:00Z",
        }),
      ),
    (e: any) => e?.status === 400 && /end date/i.test(e?.message ?? ""),
  );
  assert.equal(created.length, 0);
});
