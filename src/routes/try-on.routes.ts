// src/routes/try-on.routes.ts  → mounted at /api/try-on
//
// Step (b) surface: eligibility config, shopper photos, reservations,
// status polling, admin test-render. Vendor asset endpoints and the admin
// console land in steps (c)/(d).
//
// Auth model (design §2):
//   GET  /config               public, IP rate-limited — icon visibility only
//   POST/GET/DELETE /photos*   authenticateUser (login required, v1)
//   POST/GET    /reservations* authenticateUser, owner-or-admin reads
//   POST /admin/test-render    authenticateUser + ADMIN role

import { Router } from "express";
import multer from "multer";
import { prisma } from "../config/prisma.ts";
import { prismaDirect } from "../config/prisma.ts";
import { authenticateUser, authorizeRoles, type AuthRequest } from "../middlewares/auth.middleware.ts";
import { subscriptionService } from "../modules/subscriptions/subscription.service.ts";
import { createTryOnSettingsService } from "../modules/try-on/settings.service.ts";
import { createTryOnCreditsService } from "../modules/try-on/credits.service.ts";
import { createTryOnPhotosService } from "../modules/try-on/photos.service.ts";
import { createTryOnReservationsService, type TryOnError } from "../modules/try-on/reservations.service.ts";
import { createTryOnJobs, type RenderWorkerDeps } from "../modules/try-on/render-worker.ts";
import { tryOnRateLimit, memoryRateLimitStore, redisRateLimitStore, type RateLimitStore } from "../modules/try-on/rate-limit.ts";
import { presignTryOnGet, putTryOnObject, deleteTryOnObject, tryOnAssetKey } from "../modules/try-on/storage.ts";
import { resolveEligibility, categoryChain } from "../modules/try-on/eligibility.ts";
import sharp from "sharp";

export function createTryOnRouter(deps: {
  db?: any;
  settings?: ReturnType<typeof createTryOnSettingsService>;
  rateStore?: RateLimitStore;
  /** Test hook: replace the render dispatch (default runs one worker tick). */
  dispatchRender?: (reservationId: string) => void;
  entitlementFor?: (vendorId: string) => Promise<any>;
  /** Test hook: R2 object ops for vendor assets (default = real R2). */
  assetStorage?: { put: (key: string, body: Buffer, ct?: string) => Promise<void>; del: (key: string) => Promise<void> };
} = {}) {
  const db = deps.db ?? prisma;
  const settings = deps.settings ?? createTryOnSettingsService(db);
  const credits = createTryOnCreditsService(db);
  const entitlementFor =
    deps.entitlementFor ??
    (async (vendorId: string) => {
      const ent = await subscriptionService().entitlementFor(vendorId, "virtual_try_on");
      return {
        allowed: ent.allowed,
        granted: ent.granted,
        reason: ent.reason ?? null,
        monitor: ent.monitor,
        limits: (ent.limits ?? {}) as Record<string, number | boolean | null>,
      };
    });

  const store = deps.rateStore ?? memoryRateLimitStore();
  const getLimits = async () => (await settings.getDefaults()).rateLimits;

  const photos = createTryOnPhotosService(db, settings);

  const workerDeps: RenderWorkerDeps = {
    db: db as any,
    settings,
    credits,
    photos,
  };

  const reservations = createTryOnReservationsService({
    db: db as any,
    credits,
    settings,
    entitlementFor,
    onReserved: deps.dispatchRender ?? defaultDispatch(workerDeps),
  });

  const router = Router();
  const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  }).single("photo");
  const assetUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => (file.mimetype.startsWith("image/") ? cb(null, true) : cb(new Error("only image uploads allowed"))),
  }).single("file");

  const ok = (res: any, data: unknown, status = 200) => res.status(status).json({ success: true, data });
  const fail = (res: any, err: TryOnError | any) => {
    const status = err?.status ?? 500;
    res.status(status).json({ success: false, code: err?.code ?? "INTERNAL", message: err?.message ?? "Internal server error" });
  };

  // ── Public eligibility ────────────────────────────────────────────────
  router.get(
    "/config",
    tryOnRateLimit({
      rule: (l) => ({ max: l.configPerMinPerIp, windowMs: 60_000 }),
      keyPrefix: "tryon:cfg",
      scope: "ip",
      getLimits,
      store,
    }),
    async (req, res) => {
      try {
        const productId = String(req.query.productId ?? "");
        if (!productId) return fail(res, { status: 400, code: "PRODUCT_ID_REQUIRED", message: "productId is required" });
        const s = await settings.getDefaults();
        const elig = await resolveEligibility(db, {
          productId,
          enabledTypes: s.enabledTypes,
          costFor: (t) => s.costs[t] ?? 1,
          entitlementFor,
        });
        // Public shape: never leak plan details, provider internals or assets.
        return ok(res, {
          enabled: elig.enabled,
          type: elig.enabled ? elig.tryOnType : null,
          costCredits: elig.enabled ? elig.costCredits : null,
          requiresLogin: true,
          reason: elig.enabled ? null : elig.reason,
        });
      } catch (err) {
        return fail(res, err);
      }
    }
  );

  // ── Shopper photos ────────────────────────────────────────────────────
  const photoLimiter = (scope: "user" | "ip" | "both", pick: (l: any) => { max: number; windowMs: number }) =>
    tryOnRateLimit({ rule: pick, keyPrefix: "tryon:photo", scope, getLimits, store });

  router.post(
    "/photos",
    authenticateUser,
    photoLimiter("both", (l) => ({ max: l.photosPerHourPerUser, windowMs: 3_600_000 })),
    (req, res, next) => photoUpload(req as any, res, (err: any) => (err ? fail(res, { status: 400, code: "UPLOAD_ERROR", message: err.message }) : next())),
    async (req, res) => {
      try {
        const r = req as AuthRequest;
        const file = (req as any).file as Express.Multer.File | undefined;
        const consent = String((req.body?.consent ?? "")).toLowerCase();
        const row = await photos.upload({
          userId: r.user!.rawId,
          file: file ? { buffer: file.buffer, mimetype: file.mimetype, size: file.size, originalname: file.originalname } : (undefined as any),
          consent: consent === "true" || consent === "1" || consent === "yes",
          consentVersion: req.body?.consentVersion ? String(req.body.consentVersion) : undefined,
        });
        return ok(res, { id: row.id, expiresAt: row.expiresAt, width: row.width, height: row.height }, 201);
      } catch (err: any) {
        const status = err?.code === "CONSENT_REQUIRED" ? 400 : err?.code === "PHOTO_TOO_LARGE" ? 413 : err?.code === "BAD_FILE_TYPE" ? 415 : err?.code === "PHOTO_REQUIRED" ? 400 : 500;
        return fail(res, { status, code: err?.code ?? "UPLOAD_FAILED", message: err?.message });
      }
    }
  );

  router.get("/photos/:id", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const row = await photos.getForUser(String(req.params.id), r.user!.rawId);
      if (!row) return fail(res, { status: 404, code: "NOT_FOUND", message: "Photo not found" });
      const url = await photos.viewUrl(row);
      return ok(res, { id: row.id, expiresAt: row.expiresAt, deleted: !!row.deletedAt, url });
    } catch (err) {
      return fail(res, err);
    }
  });

  router.delete("/photos/:id", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const out = await photos.remove(String(req.params.id), r.user!.rawId);
      if (!out.ok) return fail(res, { status: 404, code: "NOT_FOUND", message: "Photo not found" });
      return ok(res, { deleted: true });
    } catch (err) {
      return fail(res, err);
    }
  });

  // ── Reservations ──────────────────────────────────────────────────────
  const resLimiter = (scope: "user" | "ip" | "both", pick: (l: any) => { max: number; windowMs: number }) =>
    tryOnRateLimit({ rule: pick, keyPrefix: "tryon:res", scope, getLimits, store });

  router.post(
    "/reservations",
    authenticateUser,
    resLimiter("user", (l) => ({ max: l.reservationsPerHourPerUser, windowMs: 3_600_000 })),
    resLimiter("ip", (l) => ({ max: l.reservationsPerHourPerIp, windowMs: 3_600_000 })),
    async (req, res) => {
      try {
        const r = req as AuthRequest;
        const { productId, photoId, type, idempotencyKey } = req.body ?? {};
        if (!productId || !photoId || !idempotencyKey) {
          return fail(res, { status: 400, code: "BAD_REQUEST", message: "productId, photoId and idempotencyKey are required" });
        }
        const { reservation, replayed } = await reservations.createReservation({
          userId: r.user!.rawId,
          productId: String(productId),
          photoId: String(photoId),
          type: type ? String(type) : "",
          idempotencyKey: String(idempotencyKey).slice(0, 128),
        });
        const described = await reservations.describe(reservation);
        return ok(res, { ...described, replayed }, replayed ? 200 : 201);
      } catch (err) {
        return fail(res, err);
      }
    }
  );

  router.get("/reservations/:id", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const row = await reservations.getForViewer(String(req.params.id), {
        userId: r.user!.rawId,
        isAdmin: r.user!.role === "ADMIN",
      });
      if (!row) return fail(res, { status: 404, code: "NOT_FOUND", message: "Reservation not found" });
      const described = await reservations.describe(row, (k) => presignTryOnGet(k, 900));
      return ok(res, described);
    } catch (err) {
      return fail(res, err);
    }
  });

  // ── Vendor wallet + usage (reads the ledger only — §1.9) ──────────────
  router.get("/vendor/wallet", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const vendorId = r.user?.vendorId;
      if (!vendorId) return fail(res, { status: 403, code: "FORBIDDEN", message: "Vendor access only" });
      const s = await settings.getDefaults();
      const monthKey = (() => { const d = new Date(Date.now() + 6 * 3_600_000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; })();
      const out: Record<string, unknown> = {};
      for (const pool of ["PLAN", "WALLET", "TEST"] as const) {
        const periodKey = pool === "PLAN" ? (s.planCreditRollover ? "ALL" : monthKey) : "ALL";
        const [ledger, held] = await Promise.all([
          credits.ledgerBalance({ pool, vendorId, periodKey }),
          credits.heldCredits({ pool, vendorId, periodKey }),
        ]);
        out[pool.toLowerCase()] = { ledger, held, available: ledger - held };
      }
      ok(res, out);
    } catch (err) { return fail(res, err); }
  });

  router.get("/vendor/usage", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const vendorId = r.user?.vendorId;
      if (!vendorId) return fail(res, { status: 403, code: "FORBIDDEN", message: "Vendor access only" });
      const month = String(req.query.month ?? "");
      const where: Record<string, unknown> = { vendorId };
      if (/^\d{4}-\d{2}$/.test(month)) {
        const [y, m] = month.split("-").map(Number);
        const start = new Date(Date.UTC(y, m - 1, 1) - 6 * 3_600_000);
        const end = new Date(Date.UTC(y, m, 1) - 6 * 3_600_000);
        where.heldAt = { gte: start, lt: end };
      }
      const rows = await (db as any).tryOnReservation.findMany({ where, orderBy: { createdAt: "desc" }, take: 200 });
      const byPool = new Map<string, { count: number; credits: number }>();
      for (const row of rows) {
        const cur = byPool.get(row.pool) ?? { count: 0, credits: 0 };
        cur.count += 1; cur.credits += row.credits ?? 0;
        byPool.set(row.pool, cur);
      }
      ok(res, { month: month || null, total: rows.length, byPool: Object.fromEntries(byPool), recent: rows.slice(0, 25) });
    } catch (err) { return fail(res, err); }
  });

  // ── Vendor product try-on assets ──────────────────────────────────────
  // Owner-scoped: product.vendorId must equal req.user.vendorId. Uploads are
  // processed (EXIF strip, ≤2048px webp) and stored privately under
  // try-on/assets/; reads are presigned GETs only.

  const ASSET_TYPES = new Set(["GARMENT_IMAGE", "TEXTURE_IMAGE", "MANIFEST"]);
  const assetStore = deps.assetStorage ?? { put: putTryOnObject, del: deleteTryOnObject };

  async function ownedProduct(productId: string, vendorId: string) {
    const product = await db.product.findUnique({
      where: { id: productId },
      select: { id: true, vendorId: true, categoryId: true, deletedAt: true, name: true },
    });
    if (!product || product.deletedAt) return { error: { status: 404, code: "NOT_FOUND", message: "Product not found" } };
    if (product.vendorId !== vendorId) return { error: { status: 403, code: "FORBIDDEN", message: "Not your product" } };
    return { product };
  }

  /** Category-chain check: an enabled try-on config must cover the product. */
  async function categoryEnabledFor(product: { categoryId: string | null }) {
    const chain = await categoryChain(db as any, product.categoryId ?? null);
    if (!chain.length) return false;
    const configs = await db.categoryTryOnConfig.findMany({ where: { categoryId: { in: chain }, enabled: true }, select: { id: true } });
    return configs.length > 0;
  }

  const describeAssets = async (rows: any[]) =>
    Promise.all(rows.map(async (a) => ({
      id: a.id, productId: a.productId, assetType: a.assetType, mimeType: a.mimeType,
      bytes: a.bytes, width: a.width, height: a.height, meta: a.meta, status: a.status,
      createdAt: a.createdAt,
      url: a.r2Key ? await presignTryOnGet(a.r2Key, 900).catch(() => null) : null,
    })));

  router.get("/vendor/products/:productId/assets", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const vendorId = r.user?.vendorId;
      if (!vendorId) return fail(res, { status: 403, code: "FORBIDDEN", message: "Vendor access only" });
      const { product, error } = await ownedProduct(String(req.params.productId), vendorId);
      if (error) return fail(res, error);
      const rows = await db.productTryOnAsset.findMany({
        where: { productId: product!.id },
        orderBy: { createdAt: "desc" },
      });
      const categoryEnabled = await categoryEnabledFor(product!);
      ok(res, { assets: await describeAssets(rows), categoryEnabled, product: { id: product!.id, name: product!.name } });
    } catch (err) { fail(res, err); }
  });

  router.post(
    "/vendor/products/:productId/assets",
    authenticateUser,
    (req, res, next) => assetUpload(req as any, res, (err: any) => (err ? fail(res, { status: 400, code: "UPLOAD_ERROR", message: err.message }) : next())),
    async (req, res) => {
      try {
        const r = req as AuthRequest;
        const vendorId = r.user?.vendorId;
        if (!vendorId) return fail(res, { status: 403, code: "FORBIDDEN", message: "Vendor access only" });
        const { product, error } = await ownedProduct(String(req.params.productId), vendorId);
        if (error) return fail(res, error);
        const file = (req as any).file as Express.Multer.File | undefined;
        if (!file?.buffer?.length) return fail(res, { status: 400, code: "ASSET_REQUIRED", message: "file is required" });
        const assetType = String(req.body?.assetType ?? "GARMENT_IMAGE").toUpperCase();
        if (!ASSET_TYPES.has(assetType)) return fail(res, { status: 400, code: "BAD_ASSET_TYPE", message: "assetType must be GARMENT_IMAGE|TEXTURE_IMAGE|MANIFEST" });
        if (!(await categoryEnabledFor(product!))) {
          return fail(res, { status: 409, code: "TRY_ON_CATEGORY_DISABLED", message: "Try-on is not enabled for this product's category yet" });
        }
        const out = await sharp(file.buffer)
          .rotate()
          .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: 85 })
          .toBuffer({ resolveWithObject: true });
        const id = crypto.randomUUID();
        const r2Key = tryOnAssetKey(product!.id, id);
        await assetStore.put(r2Key, out.data, "image/webp");
        // Replace semantics: one READY asset per (product, type).
        const prior = await db.productTryOnAsset.findMany({ where: { productId: product!.id, assetType, status: "READY" } });
        await db.productTryOnAsset.deleteMany({ where: { id: { in: prior.map((p: any) => p.id) } } });
        for (const p of prior) if (p.r2Key) await assetStore.del(p.r2Key).catch(() => {});
        const row = await db.productTryOnAsset.create({
          data: {
            id, productId: product!.id, assetType, r2Key,
            mimeType: "image/webp", bytes: out.data.length,
            width: out.info.width, height: out.info.height,
            meta: req.body?.meta ? (() => { try { return JSON.parse(String(req.body.meta)); } catch { return null; } })() : null,
            status: "READY", createdById: r.user!.rawId ?? r.user!.id,
          },
        });
        const [asset] = await describeAssets([row]);
        ok(res, { asset }, 201);
      } catch (err: any) {
        fail(res, { status: err?.code === "LIMIT_FILE_SIZE" ? 413 : 500, code: err?.code ?? "UPLOAD_FAILED", message: err?.message ?? "Upload failed" });
      }
    }
  );

  router.delete("/vendor/products/:productId/assets/:assetId", authenticateUser, async (req, res) => {
    try {
      const r = req as AuthRequest;
      const vendorId = r.user?.vendorId;
      if (!vendorId) return fail(res, { status: 403, code: "FORBIDDEN", message: "Vendor access only" });
      const { product, error } = await ownedProduct(String(req.params.productId), vendorId);
      if (error) return fail(res, error);
      const asset = await db.productTryOnAsset.findFirst({ where: { id: String(req.params.assetId), productId: product!.id } });
      if (!asset) return fail(res, { status: 404, code: "NOT_FOUND", message: "Asset not found" });
      await db.productTryOnAsset.delete({ where: { id: asset.id } });
      if (asset.r2Key) await assetStore.del(asset.r2Key).catch(() => {});
      ok(res, { deleted: true });
    } catch (err) { fail(res, err); }
  });

  // ── Admin test render (TEST pool — never debits vendor/user balances) ──
  router.post(
    "/admin/test-render",
    authenticateUser,
    authorizeRoles("ADMIN"),
    async (req, res) => {
      try {
        const r = req as AuthRequest;
        const { productId, photoId, idempotencyKey } = req.body ?? {};
        if (!productId || !photoId) {
          return fail(res, { status: 400, code: "BAD_REQUEST", message: "productId and photoId are required" });
        }
        const { reservation, replayed } = await reservations.createReservation({
          userId: r.user!.rawId,
          productId: String(productId),
          photoId: String(photoId),
          type: "",
          idempotencyKey: String(idempotencyKey ?? `test:${r.user!.rawId}:${Date.now()}`).slice(0, 128),
          forcePool: "TEST",
        });
        const described = await reservations.describe(reservation);
        return ok(res, { ...described, replayed }, replayed ? 200 : 201);
      } catch (err) {
        return fail(res, err);
      }
    }
  );

  return { router, services: { settings, credits, photos, reservations, workerDeps, createTryOnJobs } };
}

/** Default dispatch: run one render-worker tick inline (fire-and-forget). */
export function defaultDispatch(workerDeps: RenderWorkerDeps) {
  return (_reservationId: string) => {
    const jobs = createTryOnJobs(workerDeps);
    void jobs[0].run({ signal: new AbortController().signal, now: new Date() }).catch((err) =>
      console.error("[try-on] inline render tick failed", err)
    );
  };
}
