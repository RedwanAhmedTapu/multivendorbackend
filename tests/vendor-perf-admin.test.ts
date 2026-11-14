// tests/vendor-perf-admin.test.ts
//
// Phase 3.5: admin write surface with a hand-rolled Prisma fake (no DB).
//   • manual snapshot runner: dry run performs NO write, dryRun=false upserts
//   • the collector never queries cancelledByType "VENDOR"
//   • expiry list / set-expiry idempotency + AuditLog
//   • score config publish: validation, duplicate version, one active row
//   npx tsx --test tests/vendor-perf-admin.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSnapshotService } from "../src/modules/vendor-performance/snapshot.service.ts";
import { createVendorPerformanceAdminService } from "../src/modules/vendor-performance/performance.admin.service.ts";
import {
  DEFAULT_SCORE_CONFIG,
  type ScoreConfig,
} from "../src/modules/vendor-performance/scoring.config.ts";

const silentLogger = { info() {}, warn() {}, error() {} };

interface Recorder {
  productUpdates: { id: string; data: Record<string, unknown> }[];
  upserts: Record<string, unknown>[];
  audits: Record<string, unknown>[];
  counts: Record<string, unknown>[];
  configWrites: { op: string; args: Record<string, unknown> }[];
}

function snapshotFakeDb(options: { products?: any[] } = {}) {
  const rec: Recorder = {
    productUpdates: [],
    upserts: [],
    audits: [],
    counts: [],
    configWrites: [],
  };

  const db: any = {
    __rec: rec,
    vendor: {
      findUnique: async () => ({ id: "v1", accountType: "STANDARD", vatRegistered: true }),
      findMany: async () => [],
    },
    vendorOrder: {
      count: async (args: any) => {
        rec.counts.push(args?.where ?? {});
        if (args?.where?.cancelledByType === "VENDOR") {
          throw new Error('collector must not query cancelledByType "VENDOR"');
        }
        return 0;
      },
      findMany: async () => [],
      aggregate: async () => ({ _sum: { subtotal: null } }),
    },
    vendorReturn: { findMany: async () => [] },
    refundRecord: { count: async () => 0 },
    product: {
      findMany: async () => options.products ?? [],
      update: async (args: any) => {
        rec.productUpdates.push({ id: args.where.id, data: args.data });
        return args.data;
      },
    },
    review: { findMany: async () => [] },
    vendorDocument: { findMany: async () => [] },
    user: { findUnique: async () => null },
    loginHistory: { findFirst: async () => null, findMany: async () => [] },
    vendorPerformanceConfig: { findFirst: async () => null },
    vendorPerformanceSnapshot: {
      upsert: async (args: any) => {
        rec.upserts.push(args);
        return args.create;
      },
    },
  };
  return db;
}

const incompleteProduct = {
  id: "p1",
  description: "short",
  categoryId: null,
  completenessScore: 10,
  images: [],
  variants: [{ price: 100, stock: 5, images: [] }],
};

test("dry run computes a snapshot and writes nothing", async () => {
  const db = snapshotFakeDb({ products: [incompleteProduct] });
  const snapshot = createSnapshotService({ db, logger: silentLogger });
  const now = new Date("2026-11-14T06:00:00.000Z");

  const result = await snapshot.runOne("v1", { dryRun: true }, now);

  assert.equal(result.dryRun, true);
  assert.equal(result.vendorId, "v1");
  assert.ok(result.snapshot.grade);
  assert.equal(result.productCompleteness.length, 1);
  assert.equal(result.productCompleteness[0].written, false);
  assert.equal(db.__rec.productUpdates.length, 0, "dry run must not update products");
  assert.equal(db.__rec.upserts.length, 0, "dry run must not write a snapshot row");
});

test("dryRun=false persists the snapshot and product scores", async () => {
  const db = snapshotFakeDb({ products: [incompleteProduct] });
  const snapshot = createSnapshotService({ db, logger: silentLogger });

  const result = await snapshot.runOne(
    "v1",
    { dryRun: false },
    new Date("2026-11-14T06:00:00.000Z"),
  );

  assert.equal(result.dryRun, false);
  assert.equal(db.__rec.productUpdates.length, 1);
  assert.equal(db.__rec.productUpdates[0].id, "p1");
  assert.equal(db.__rec.upserts.length, 1);
  const upsert = db.__rec.upserts[0] as any;
  assert.equal(upsert.where.vendorId_day.vendorId, "v1");
  assert.equal(upsert.update.configVersion, `${result.snapshot.configVersion}`);
});

test("the collector never filters on cancelledByType VENDOR", async () => {
  const db = snapshotFakeDb();
  const snapshot = createSnapshotService({ db, logger: silentLogger });
  await snapshot.runOne("v1", { dryRun: true }, new Date("2026-11-14T06:00:00.000Z"));

  const adminFaultQuery = db.__rec.counts.find(
    (where: any) =>
      where?.cancelledByType === "ADMIN" &&
      Array.isArray(where?.OR) &&
      where.OR.some((clause: any) => clause?.cancelReason?.startsWith === "VENDOR_UNABLE") &&
      where.OR.some((clause: any) => clause?.cancelReason?.startsWith === "OUT_OF_STOCK"),
  );
  assert.ok(adminFaultQuery, "vendor-fault cancels come from the admin reason category");
});

test("runOne surfaces a 404 for an unknown vendor", async () => {
  const db = snapshotFakeDb();
  db.vendor.findUnique = async () => null;
  const snapshot = createSnapshotService({ db, logger: silentLogger });

  await assert.rejects(
    () => snapshot.runOne("missing", { dryRun: true }),
    (error: any) => error.statusCode === 404,
  );
});

function adminFakeDb(overrides: Record<string, any> = {}) {
  const rec = { updates: [] as any[], audits: [] as any[], creates: [] as any[] };
  const db: any = {
    __rec: rec,
    vendorDocument: {
      count: async () => 1,
      findMany: async () => [
        {
          id: "d1",
          vendorId: "v1",
          type: "TRADE_LICENSE",
          verificationStatus: "EXPIRY_UNKNOWN",
          filePath: "/f.pdf",
          createdAt: new Date("2026-01-01T00:00:00Z"),
          updatedAt: new Date("2026-02-01T00:00:00Z"),
          vendor: { id: "v1", storeName: "Store", status: "ACTIVE" },
        },
      ],
      findUnique: async () => ({
        id: "d1",
        vendorId: "v1",
        type: "TRADE_LICENSE",
        verificationStatus: "EXPIRY_UNKNOWN",
        expiresAt: null,
      }),
      update: async (args: any) => {
        rec.updates.push(args);
        return {
          id: args.where.id,
          type: "TRADE_LICENSE",
          expiresAt: args.data.expiresAt,
          verificationStatus: args.data.verificationStatus,
          updatedAt: new Date(),
        };
      },
    },
    auditLog: {
      create: async (args: any) => {
        rec.audits.push(args);
        return args.data;
      },
    },
    vendorPerformanceConfig: {
      findFirst: async (args: any) =>
        args?.where?.version ? null : null,
      updateMany: async () => ({ count: 1 }),
      create: async (args: any) => {
        rec.creates.push(args);
        return { id: "cfg1", ...args.data, createdAt: new Date() };
      },
    },
    $transaction: async (fn: any) => fn(db),
    ...overrides,
  };
  return db;
}

test("expiry-missing list returns vendor + document + verifiedAt", async () => {
  const db = adminFakeDb();
  const admin = createVendorPerformanceAdminService({ db });

  const page = await admin.listExpiryMissing({ page: 1, limit: 10 });
  assert.equal(page.total, 1);
  assert.equal(page.items[0].vendor.storeName, "Store");
  assert.equal(page.items[0].document.type, "TRADE_LICENSE");
  assert.deepEqual(page.items[0].document.verifiedAt, new Date("2026-02-01T00:00:00Z"));
});

test("set expiry is idempotent: the same date writes nothing", async () => {
  const db = adminFakeDb();
  db.vendorDocument.findUnique = async () => ({
    id: "d1",
    vendorId: "v1",
    type: "TRADE_LICENSE",
    verificationStatus: "APPROVED",
    expiresAt: new Date("2027-01-01T00:00:00Z"),
  });
  const admin = createVendorPerformanceAdminService({ db });

  const result = await admin.setDocumentExpiry("d1", "2027-01-01T00:00:00.000Z", { userId: "u1" });
  assert.equal(result.changed, false);
  assert.equal(db.__rec.updates.length, 0);
  assert.equal(db.__rec.audits.length, 0);
});

test("set expiry updates the document, revives it and writes an AuditLog", async () => {
  const db = adminFakeDb();
  const admin = createVendorPerformanceAdminService({ db });

  const result = await admin.setDocumentExpiry("d1", "2027-01-01T00:00:00.000Z", {
    userId: "u1",
    ipAddress: "127.0.0.1",
  });
  assert.equal(result.changed, true);
  assert.equal(result.revived, true);
  assert.equal(result.document.status, "APPROVED");
  assert.equal(db.__rec.updates.length, 1);
  assert.equal(db.__rec.audits.length, 1);
  assert.equal(db.__rec.audits[0].data.action, "VENDOR_DOCUMENT_EXPIRY_SET");
  assert.equal(db.__rec.audits[0].data.userId, "u1");
});

test("set expiry rejects a document type without an expiry", async () => {
  const db = adminFakeDb();
  db.vendorDocument.findUnique = async () => ({
    id: "d2",
    vendorId: "v1",
    type: "PAN_CARD",
    verificationStatus: "APPROVED",
    expiresAt: null,
  });
  const admin = createVendorPerformanceAdminService({ db });
  await assert.rejects(
    () => admin.setDocumentExpiry("d2", "2027-01-01T00:00:00.000Z", {}),
    (error: any) => error.statusCode === 422,
  );
});

test("getActiveConfig falls back to the code defaults when no row exists", async () => {
  const admin = createVendorPerformanceAdminService({ db: adminFakeDb() });
  const active = await admin.getActiveConfig();
  assert.equal(active.source, "default");
  assert.deepEqual(active.config, DEFAULT_SCORE_CONFIG);
});

test("publishConfig rejects an invalid config with field errors", async () => {
  const admin = createVendorPerformanceAdminService({ db: adminFakeDb() });
  await assert.rejects(
    () =>
      admin.publishConfig({
        config: { ...DEFAULT_SCORE_CONFIG, groups: [] },
      }),
    (error: any) => error.statusCode === 400 && error.errors.includes("groups must be a non-empty array"),
  );
});

test("publishConfig rejects a duplicate version", async () => {
  const db = adminFakeDb();
  db.vendorPerformanceConfig.findFirst = async (args: any) =>
    args?.where?.version ? { id: "existing" } : null;
  const admin = createVendorPerformanceAdminService({ db });

  await assert.rejects(
    () => admin.publishConfig({ config: DEFAULT_SCORE_CONFIG }),
    (error: any) => error.statusCode === 409,
  );
});

test("publishConfig deactivates the old row and audits the new version", async () => {
  const db = adminFakeDb();
  const admin = createVendorPerformanceAdminService({ db });

  const published = await admin.publishConfig(
    { config: { ...DEFAULT_SCORE_CONFIG, version: "score-v2" } as ScoreConfig, note: "tuning" },
    { userId: "admin1" },
  );

  assert.equal(published.version, "score-v2");
  assert.equal(published.isActive, true);
  assert.equal(db.__rec.creates.length, 1);
  assert.equal(db.__rec.audits.length, 1);
  assert.equal(db.__rec.audits[0].data.action, "VENDOR_PERFORMANCE_CONFIG_PUBLISHED");
  assert.equal(db.__rec.audits[0].data.userId, "admin1");
});
