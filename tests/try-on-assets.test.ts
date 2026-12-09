// tests/try-on-assets.test.ts
//
// Step (d) coverage, DB-free: vendor product try-on asset routes
// (GET/POST/DELETE /vendor/products/:productId/assets). authenticateUser's
// prisma lookups are stubbed (courier-security pattern); route handlers are
// pulled from the real router stack. R2 object ops are injected fakes.
//
//   A1 GET list        → owner sees assets + presigned url; non-owner 403;
//                        customer (no vendorId) 403; anonymous 401
//   A2 POST upload     → owner + category enabled → 201 READY webp asset,
//                        prior READY same-type replaced; category OFF → 409
//   A3 DELETE          → owner deletes row; non-owner 403; missing 404
//
// Run: ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/try-on-assets.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import { prisma } from "../src/config/prisma.ts";
import { createTryOnRouter } from "../src/routes/try-on.routes.ts";

process.env.ACCESS_TOKEN_SECRET ??= "test-only-secret";

// ── fakes ────────────────────────────────────────────────────────────────

const VENDOR = { id: "U_V1", role: "VENDOR", vendorId: "V1" };
const OTHER_VENDOR = { id: "U_V2", role: "VENDOR", vendorId: "V2" };
const CUSTOMER = { id: "U_C", role: "CUSTOMER", vendorId: null };

const PRODUCT = { id: "P1", vendorId: "V1", categoryId: "CAT1", deletedAt: null, name: "Dress" };
const CAT = { id: "CAT1", parentId: null };
const CFG_ON = { id: "cfg1", categoryId: "CAT1", enabled: true };

class FakeDb {
  assets: any[] = [];
  cfgs: any[] = [CFG_ON];
  cats: Record<string, any> = { CAT1: CAT };
  products: Record<string, any> = { P1: PRODUCT };

  product = { findUnique: async ({ where }: any) => this.products[where.id] ?? null };
  category = { findUnique: async ({ where }: any) => this.cats[where.id] ?? null };
  categoryTryOnConfig = {
    findMany: async ({ where }: any = {}) => {
      const ids = where?.categoryId?.in as string[] | undefined;
      const enabledOnly = where?.enabled === true;
      return this.cfgs.filter((c) => (!ids || ids.includes(c.categoryId)) && (!enabledOnly || c.enabled));
    },
  };
  productTryOnAsset = {
    findMany: async ({ where }: any = {}) => this.assets.filter((a) => !where?.productId || a.productId === where.productId),
    findFirst: async ({ where }: any = {}) => this.assets.find((a) => a.id === where.id && (!where.productId || a.productId === where.productId)) ?? null,
    create: async ({ data }: any) => { const row = { ...data, createdAt: new Date() }; this.assets.push(row); return row; },
    delete: async ({ where }: any) => { this.assets = this.assets.filter((a) => a.id !== where.id); return {}; },
    deleteMany: async ({ where }: any = {}) => {
      const ids = where?.id?.in as string[] | undefined;
      const before = this.assets.length;
      this.assets = this.assets.filter((a) => !(ids ? ids.includes(a.id) : true));
      return { count: before - this.assets.length };
    },
  };
}

// ── auth stubbing (same pattern as courier-routes.security.test.ts) ──────

function stubAuth() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  const users: Record<string, any> = { U_V1: VENDOR, U_V2: OTHER_VENDOR, U_C: CUSTOMER };
  set(prisma.user, "findUnique", async ({ where }: any) => {
    const u = users[where.id];
    return u ? { id: u.id, name: "n", email: null, role: u.role, isActive: true, vendorId: u.vendorId } : null;
  });
  set(prisma.vendor, "findUnique", async ({ where }: any) =>
    ["V1", "V2"].includes(where.id) ? { id: where.id, storeName: "Store", email: null } : null);
  set(prisma.employee, "findFirst", async () => null);
  return () => restores.reverse().forEach((r) => r());
}

function reqFor(who: typeof VENDOR | typeof OTHER_VENDOR | typeof CUSTOMER | null, method: string, path: string, extra: any = {}) {
  const headers: Record<string, string> = {};
  if (who) headers.authorization = `Bearer ${jwt.sign({ id: who.id, role: who.role }, process.env.ACCESS_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "5m" })}`;
  const params: Record<string, string> = {};
  const m = path.match(/\/vendor\/products\/([^/]+)\/assets(?:\/([^/]+))?/);
  if (m) { params.productId = m[1]; if (m[2]) params.assetId = m[2]; }
  return { method: method.toUpperCase(), path, url: path, headers, body: {}, query: {}, params, ...extra } as any;
}

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

/** Runs one middleware/handler; resolves "next" or "ended". */
function run(fn: any, req: any, res: any): Promise<"next" | "ended"> {
  return new Promise((resolve, reject) => {
    try {
      const out = fn(req, res, (err?: unknown) => (err ? reject(err) : resolve("next")));
      if (out && typeof out.then === "function") {
        out.then(() => { if (res.body !== undefined || res.ended) resolve("ended"); }).catch(reject);
      }
    } catch (e) { reject(e); }
  });
}

function routeLayer(router: any, method: string, path: string) {
  const layer = router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} exists`);
  return layer.route.stack.map((s: any) => s.handle);
}

async function callRoute(router: any, method: string, path: string, req: any, res = fakeRes()) {
  const handles = routeLayer(router, method, path);
  for (const h of handles) {
    // Handlers that write res.json end the chain; multer/auth call next().
    const outcome = await Promise.race([
      run(h, req, res),
      new Promise<"ended">((resolve) => setImmediate(() => { if (res.body !== undefined) resolve("ended"); })),
    ]);
    if (outcome === "ended" || res.body !== undefined) return res;
  }
  return res;
}

const fakeStorage = () => {
  const calls = { put: [] as string[], del: [] as string[] };
  return { calls, store: { put: async (k: string) => { calls.put.push(k); }, del: async (k: string) => { calls.del.push(k); } } };
};

async function pngBuffer() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 80, b: 200 } } }).png().toBuffer();
}

// ── A1: GET list ─────────────────────────────────────────────────────────

test("A1 GET assets: owner 200, other vendor 403, customer 403, anonymous 401", async () => {
  const restore = stubAuth();
  try {
    const db = new FakeDb();
    db.assets.push({ id: "a1", productId: "P1", assetType: "GARMENT_IMAGE", r2Key: "try-on/assets/P1/a1.webp", mimeType: "image/webp", bytes: 100, width: 64, height: 64, status: "READY", createdAt: new Date() });
    const { router } = createTryOnRouter({ db: db as any });

    const okRes = await callRoute(router, "get", "/vendor/products/:productId/assets", reqFor(VENDOR, "GET", "/vendor/products/P1/assets"));
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.assets.length, 1);
    assert.equal(okRes.body.data.assets[0].assetType, "GARMENT_IMAGE");
    assert.match(okRes.body.data.assets[0].url ?? "", /^https:\/\/signed\.test|^http/, "presigned url present");
    assert.equal(okRes.body.data.categoryEnabled, true);

    const other = await callRoute(router, "get", "/vendor/products/:productId/assets", reqFor(OTHER_VENDOR, "GET", "/vendor/products/P1/assets"));
    assert.equal(other.statusCode, 403);

    const cust = await callRoute(router, "get", "/vendor/products/:productId/assets", reqFor(CUSTOMER, "GET", "/vendor/products/P1/assets"));
    assert.equal(cust.statusCode, 403);

    const anon = await callRoute(router, "get", "/vendor/products/:productId/assets", reqFor(null, "GET", "/vendor/products/P1/assets"));
    assert.equal(anon.statusCode, 401);
  } finally { restore(); }
});

// ── A2: POST upload ──────────────────────────────────────────────────────

test("A2 POST asset: owner upload → READY webp, replaces prior; category OFF → 409; non-owner → 403", async () => {
  const restore = stubAuth();
  try {
    const db = new FakeDb();
    db.assets.push({ id: "old1", productId: "P1", assetType: "GARMENT_IMAGE", r2Key: "try-on/assets/P1/old1.webp", mimeType: "image/webp", bytes: 50, status: "READY", createdAt: new Date() });
    const { calls, store } = fakeStorage();
    const { router } = createTryOnRouter({ db: db as any, assetStorage: store });
    const layer = routeLayer(router, "post", "/vendor/products/:productId/assets");
    const handler = layer[layer.length - 1]; // skip multer

    const buf = await pngBuffer();
    // handler invoked directly (multer/auth skipped) — set req.user as
    // authenticateUser would for a VENDOR session.
    const mkReq = (who: any) => reqFor(who, "POST", "/vendor/products/P1/assets", {
      params: { productId: "P1" },
      user: { rawId: who?.id ?? null, id: who?.id ?? null, role: who?.role ?? null, vendorId: who?.vendorId ?? null },
      file: { buffer: buf, mimetype: "image/png", size: buf.length, originalname: "g.png" },
      body: { assetType: "GARMENT_IMAGE" },
    });

    // non-owner first
    const forbid = fakeRes();
    await handler(mkReq(OTHER_VENDOR), forbid);
    assert.equal(forbid.statusCode, 403);

    // owner upload — replaces old1
    const res = fakeRes();
    await handler(mkReq(VENDOR), res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.asset.status, "READY");
    assert.equal(res.body.data.asset.mimeType, "image/webp");
    assert.equal(calls.put.length, 1);
    assert.ok(calls.del.includes("try-on/assets/P1/old1.webp"), "old R2 object deleted");
    assert.equal(db.assets.filter((a) => a.status === "READY" && a.assetType === "GARMENT_IMAGE").length, 1, "exactly one READY garment asset");

    // category disabled → 409
    db.cfgs = [];
    const res2 = fakeRes();
    await handler(mkReq(VENDOR), res2);
    assert.equal(res2.statusCode, 409);
    assert.equal(res2.body.code, "TRY_ON_CATEGORY_DISABLED");
  } finally { restore(); }
});

// ── A3: DELETE ───────────────────────────────────────────────────────────

test("A3 DELETE asset: owner 200, non-owner 403, missing 404", async () => {
  const restore = stubAuth();
  try {
    const db = new FakeDb();
    db.assets.push({ id: "a1", productId: "P1", assetType: "GARMENT_IMAGE", r2Key: "try-on/assets/P1/a1.webp", mimeType: "image/webp", bytes: 10, status: "READY", createdAt: new Date() });
    const { calls, store } = fakeStorage();
    const { router } = createTryOnRouter({ db: db as any, assetStorage: store });
    const mkReq = (who: any, assetId = "a1") => reqFor(who, "DELETE", `/vendor/products/P1/assets/${assetId}`, { params: { productId: "P1", assetId } });

    const forbid = await callRoute(router, "delete", "/vendor/products/:productId/assets/:assetId", mkReq(OTHER_VENDOR));
    assert.equal(forbid.statusCode, 403);

    const missing = await callRoute(router, "delete", "/vendor/products/:productId/assets/:assetId", mkReq(VENDOR, "nope"));
    assert.equal(missing.statusCode, 404);

    const okRes = await callRoute(router, "delete", "/vendor/products/:productId/assets/:assetId", mkReq(VENDOR));
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.deleted, true);
    assert.equal(db.assets.length, 0);
    assert.ok(calls.del.includes("try-on/assets/P1/a1.webp"));
  } finally { restore(); }
});
