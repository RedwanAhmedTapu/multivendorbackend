// tests/vendor-perf-detail.test.ts
//
// Phase 4 admin detail reads + pure helpers (no DB):
//   • catalog completeness issues and weakest-first ordering
//   • KYC document view: state, grace countdown, notices, headline/weight
//   • history window clamp/order and catalog mapping via a fake Prisma client
//   • listAdmin previous-day trend join, sort passthrough, distribution extras
//   npx tsx --test tests/vendor-perf-detail.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalogView, catalogIssues } from "../src/modules/vendor-performance/catalog-insights.ts";
import { buildVendorKycView } from "../src/modules/vendor-performance/kyc-view.ts";
import { createVendorPerformanceDetailService } from "../src/modules/vendor-performance/performance.detail.service.ts";
import { createVendorPerformanceReadService } from "../src/modules/vendor-performance/performance.read.service.ts";
import { DEFAULT_PERFORMANCE_CONFIG } from "../src/modules/vendor-performance/performance.config.ts";

const config = DEFAULT_PERFORMANCE_CONFIG;
const NOW = new Date("2026-11-14T06:00:00.000Z");
const kycConfig = { graceDays: 7, noticeWindows: [30, 15, 7] as const };
const businessCtx = { accountType: "BUSINESS", vatRegistered: true };

const baseProduct = {
  isActive: true,
  isDeleted: false,
  imageCount: 3,
  description: "x".repeat(150),
  hasPositivePrice: true,
  hasStock: true,
  hasCategory: true,
};

test("catalog issues name exactly what is missing", () => {
  const issues = catalogIssues(
    { ...baseProduct, imageCount: 1, description: "short", hasStock: false },
    config,
  );
  assert.deepEqual(
    issues.map((issue) => issue.code).sort(),
    ["DESCRIPTION", "IMAGES", "STOCK"],
  );
  assert.equal(issues.find((issue) => issue.code === "IMAGES")?.actual, 1);
  assert.equal(issues.find((issue) => issue.code === "IMAGES")?.target, config.productMinImages);
  assert.equal(catalogIssues(baseProduct, config).length, 0);
});

test("catalog view is weakest-first and summarises qualified share", () => {
  const view = buildCatalogView(
    [
      { ...baseProduct, id: "good", name: "Good product" },
      { ...baseProduct, id: "bad", name: "Bad product", imageCount: 0, hasCategory: false },
    ],
    config,
  );
  assert.equal(view.items[0].id, "bad");
  assert.equal(view.summary.total, 2);
  assert.equal(view.summary.qualified, 1);
  assert.equal(view.summary.minImages, config.productMinImages);
  assert.ok((view.summary.averageCompletenessPct ?? 0) > 0);
});

test("KYC view computes state, grace countdown and headline", () => {
  const view = buildVendorKycView(
    [
      {
        id: "d1",
        type: "TRADE_LICENSE",
        verificationStatus: "APPROVED",
        expiresAt: new Date("2026-11-19T06:00:00.000Z"), // 5 days
        createdAt: new Date("2026-01-01T00:00:00Z"),
        notices: [{ window: 30, notifiedAt: new Date() }],
      },
      {
        id: "d2",
        type: "VAT_CERTIFICATE",
        verificationStatus: "EXPIRY_UNKNOWN",
        expiresAt: null,
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      { id: "d3", type: "TIN_CERTIFICATE", verificationStatus: "APPROVED", expiresAt: null, createdAt: new Date() },
      { id: "d4", type: "NATIONAL_ID_FRONT", verificationStatus: "APPROVED", expiresAt: null, createdAt: new Date() },
      { id: "d5", type: "NATIONAL_ID_BACK", verificationStatus: "APPROVED", expiresAt: null, createdAt: new Date() },
    ],
    businessCtx,
    NOW,
    kycConfig,
  );

  const trade = view.documents.find((doc) => doc.type === "TRADE_LICENSE")!;
  assert.equal(trade.state, "EXPIRING_SOON");
  assert.equal(trade.daysLeft, 5);
  assert.equal(trade.graceDaysLeft, 12);
  assert.equal(trade.requiresExpiry, true);
  assert.equal(trade.notices.length, 1);

  assert.equal(view.headline, "EXPIRY_UNKNOWN");
  assert.equal(view.validWeightPct, 90); // 4.5 of 5 required docs
  assert.equal(view.restricted, false);
});

test("KYC view flags restriction once grace is past", () => {
  const view = buildVendorKycView(
    [
      {
        id: "d1",
        type: "TRADE_LICENSE",
        verificationStatus: "EXPIRED",
        expiresAt: new Date("2026-11-01T06:00:00.000Z"), // 13 days ago, grace 7
        createdAt: new Date(),
      },
    ],
    { accountType: "BUSINESS", vatRegistered: false },
    NOW,
    kycConfig,
  );
  assert.equal(view.restricted, true);
  assert.equal(view.headline, "EXPIRED");
  const trade = view.documents[0];
  assert.equal(trade.state, "EXPIRED");
  assert.equal(trade.graceDaysLeft, -6);
});

function detailFakeDb() {
  const db: any = {
    vendorPerformanceSnapshot: {
      findMany: async (args: any) => {
        assert.equal(args.where.vendorId, "v1");
        assert.equal(args.take, 3);
        return [
          { day: new Date("2026-11-14"), overallScore: 80, grade: "B", coveragePct: 100, configVersion: "p+s", orderCount: 20, acceptRate: 95, onTimeDispatchRate: 90, vendorFaultCancelRate: 0, grossRevenue: 1000n },
          { day: new Date("2026-11-13"), overallScore: 75, grade: "B", coveragePct: 90, configVersion: "p+s", orderCount: 18, acceptRate: 90, onTimeDispatchRate: 88, vendorFaultCancelRate: null, grossRevenue: null },
          { day: new Date("2026-11-12"), overallScore: null, grade: "NOT_ENOUGH_DATA", coveragePct: 20, configVersion: "p+s", orderCount: 3, acceptRate: null, onTimeDispatchRate: null, vendorFaultCancelRate: null, grossRevenue: null },
        ];
      },
    },
    product: {
      findMany: async () => [
        {
          id: "p2",
          name: "Weak",
          description: "no",
          categoryId: null,
          images: [],
          variants: [{ price: 0, stock: 0, images: [] }],
        },
        {
          id: "p1",
          name: "Strong",
          description: "x".repeat(200),
          categoryId: "c1",
          images: [{ id: "i1" }, { id: "i2" }],
          variants: [{ price: 100, stock: 2, images: [{ id: "i3" }] }],
        },
      ],
    },
    vendor: {
      findUnique: async (args: any) =>
        args.where.id === "missing"
          ? null
          : { id: "v1", accountType: "BUSINESS", vatRegistered: true, kycRestrictedAt: null },
    },
    vendorDocument: {
      findMany: async () => [
        {
          id: "d1",
          type: "TRADE_LICENSE",
          verificationStatus: "APPROVED",
          expiresAt: new Date("2027-01-01T00:00:00Z"),
          createdAt: new Date("2026-01-01T00:00:00Z"),
          kycNotices: [{ window: 30, notifiedAt: new Date("2026-11-01T00:00:00Z") }],
        },
      ],
    },
  };
  return db;
}

test("history clamps the window and returns oldest-first rows", async () => {
  const service = createVendorPerformanceDetailService({ db: detailFakeDb() });
  const history = await service.getHistory("v1", 3);

  assert.equal(history.days.length, 3);
  assert.equal(history.days[0].day.toISOString().slice(0, 10), "2026-11-12");
  assert.equal(history.days[2].overallScore, 80);
  assert.equal(history.days[2].grossRevenue, 1000); // Decimal → number
  assert.equal(history.days[0].overallScore, null); // never a fabricated 0
});

test("catalog detail maps images/variants and sorts weakest first", async () => {
  const service = createVendorPerformanceDetailService({ db: detailFakeDb() });
  const catalog = await service.getCatalog("v1", 10);

  assert.equal(catalog.summary.total, 2);
  assert.equal(catalog.items[0].id, "p2");
  assert.ok(catalog.items[0].issues.some((issue: any) => issue.code === "IMAGES"));
  assert.equal(catalog.items[0].completenessScore, 6); // active-only credit + short description
});

test("kyc detail returns documents, notices and a 404 for unknown vendors", async () => {
  const service = createVendorPerformanceDetailService({ db: detailFakeDb() });
  const kyc = await service.getKyc("v1");

  assert.equal(kyc.vendorId, "v1");
  assert.equal(kyc.graceDays, 7);
  assert.equal(kyc.documents[0].label, "Trade license");
  assert.equal(kyc.documents[0].notices[0].window, 30);

  await assert.rejects(
    () => service.getKyc("missing"),
    (error: any) => error.statusCode === 404,
  );
});

function listFakeDb() {
  const latest = new Date("2026-11-14");
  const previous = new Date("2026-11-13");
  // Two vendors: v1 has a previous day (trend), v2 does not.
  const pairs = [
    { vendorId: "v1", day: latest },
    { vendorId: "v1", day: previous },
    { vendorId: "v2", day: latest },
  ];

  const db: any = {
    vendorPerformanceSnapshot: {
      findMany: async (args: any) => {
        // latestDaysByVendor: every (vendorId, day) pair, newest first per vendor
        if (args.orderBy && args.select?.vendorId && args.select?.day) return pairs;
        // listAdmin latest rows: OR of per-vendor {vendorId, day} + vendor include
        if (args.include?.vendor) {
          return [
            {
              vendorId: "v1",
              day: latest,
              vendor: { id: "v1", storeName: "Store" },
              overallScore: 80,
              grade: "B",
              coveragePct: 100,
            },
            {
              vendorId: "v2",
              day: latest,
              vendor: { id: "v2", storeName: "Shop" },
              overallScore: 60,
              grade: "C",
              coveragePct: 100,
            },
          ];
        }
        // previous-day join: OR of {vendorId, day} with score select (no coveragePct)
        if (args.select?.overallScore && args.select?.grade && !args.select?.coveragePct) {
          return [{ vendorId: "v1", day: previous, overallScore: 70, grade: "B" }];
        }
        // getDistribution rows
        if (args.select?.coveragePct) {
          return [
            { coveragePct: 100, groupScores: { order: 90 }, overallScore: 80, grade: "B" },
            { coveragePct: 40, groupScores: { order: 60 }, overallScore: null, grade: "NOT_ENOUGH_DATA" },
            { coveragePct: null, groupScores: null, overallScore: null, grade: "AT_RISK" },
          ];
        }
        return [];
      },
      count: async () => 2,
      groupBy: async () => [
        { grade: "B", _count: { _all: 2 } },
        { grade: "AT_RISK", _count: { _all: 1 } },
      ],
      findFirst: async () => ({ day: latest }),
    },
    __calls: {},
  };
  return db;
}

test("list uses each vendor's latest snapshot and joins the previous day", async () => {
  const db = listFakeDb();
  const service = createVendorPerformanceReadService({ db });
  const page = await service.listAdmin({ page: 1, limit: 20 });

  assert.equal(page.day instanceof Date, true);
  assert.equal(page.previousDay instanceof Date, true);
  // Both vendors appear even though only v1 has a previous day.
  assert.equal(page.items.length, 2);
  const v1 = page.items.find((item: any) => item.vendorId === "v1");
  assert.deepEqual(v1.previous, { day: page.previousDay, overallScore: 70, grade: "B" });
  const v2 = page.items.find((item: any) => item.vendorId === "v2");
  assert.equal(v2.previous, null);
  // score_desc ordering is applied in memory (nulls last).
  const desc = await service.listAdmin({ page: 1, limit: 20, sort: "score_desc" });
  assert.equal(desc.items[0].vendorId, "v1");
});

test("distribution reports average score and attention count", async () => {
  const db = listFakeDb();
  const service = createVendorPerformanceReadService({ db });
  const distribution = await service.getDistribution();

  assert.equal(distribution.total, 3);
  assert.equal(distribution.averageScore, 80);
  assert.equal(distribution.scoredVendors, 1);
  assert.equal(distribution.needsAttention, 2); // NOT_ENOUGH_DATA + AT_RISK
  assert.equal(distribution.grades.length, 3); // one row per grade
  assert.ok(distribution.grades.every((entry: any) => entry.count === 1));
  assert.equal(distribution.coverage.unknown, 1);
});
