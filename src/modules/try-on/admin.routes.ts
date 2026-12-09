// src/modules/try-on/admin.routes.ts — mounted at /api/try-on/admin
//
// Step (c) admin surface. All routes: authenticateUser + ADMIN.
// Settings writes are audit-logged (audit_logs, entity "TryOnSetting" /
// "TryOnProvider" / "TryOnCategoryConfig" / "TryOnWalletGrant") with
// who/when/old/new — same pattern as vendor-performance.

import { Router } from "express";
import { prisma } from "../../config/prisma.ts";
import { prismaDirect } from "../../config/prisma.ts";
import { authenticateUser, authorizeRoles, type AuthRequest } from "../../middlewares/auth.middleware.ts";
import { createTryOnSettingsService } from "./settings.service.ts";
import { createTryOnCreditsService } from "./credits.service.ts";
import { encryptSecret, maskSecret, isMaskedSecret } from "../../lib/courier/credential-cipher.ts";
import { resolveTryOnProvider } from "./providers/registry.ts";
import type { TryOnType } from "./providers/adapter.ts";

const ok = (res: any, data: unknown, status = 200) => res.status(status).json({ success: true, data });
const fail = (res: any, status: number, code: string, message: string) => res.status(status).json({ success: false, code, message });

function actorOf(req: any) {
  return {
    userId: req.user?.rawId ?? req.user?.id ?? null,
    ipAddress: req.ip ?? req.headers?.["x-forwarded-for"] ?? null,
    userAgent: req.headers?.["user-agent"] ?? null,
  };
}

async function audit(db: any, actor: ReturnType<typeof actorOf>, action: string, entity: string, entityId: string, oldData: unknown, newData: unknown) {
  await db.auditLog.create({
    data: { action, entity, entityId, oldData: oldData as any, newData: newData as any, userId: actor.userId, ipAddress: actor.ipAddress, userAgent: actor.userAgent },
  });
}

const TRY_ON_TYPES = ["APPAREL", "BEAUTY", "SURFACE"] as const;

export function createTryOnAdminRouter(deps: { db?: any; settings?: ReturnType<typeof createTryOnSettingsService> } = {}) {
  const db = deps.db ?? prisma;
  const settings = deps.settings ?? createTryOnSettingsService(db);
  const credits = createTryOnCreditsService(db);
  const router = Router();
  router.use(authenticateUser, authorizeRoles("ADMIN"));

  // ── Providers ─────────────────────────────────────────────────────────
  const maskProvider = (p: any) => ({
    ...p,
    credentials: undefined,
    credential: p.credentials?.[0]
      ? {
          id: p.credentials[0].id,
          environment: p.credentials[0].environment,
          isActive: p.credentials[0].isActive,
          apiKey: p.credentials[0].apiKey ? maskSecret(p.credentials[0].apiKey) : null,
          apiSecret: p.credentials[0].apiSecret ? "••••" : null,
          headerName: p.credentials[0].headerName ?? null,
        }
      : null,
  });

  router.get("/providers", async (_req, res) => {
    try {
      const rows = await db.tryOnProvider.findMany({
        orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
        include: { credentials: { where: { isActive: true }, take: 1 } },
      });
      ok(res, rows.map(maskProvider));
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  router.post("/providers", async (req, res) => {
    try {
      const b = req.body ?? {};
      if (!b.key || !b.name || !b.kind) return fail(res, 400, "BAD_REQUEST", "key, name and kind are required");
      if (!["MOCK", "HTTP_API", "SELF_HOSTED"].includes(b.kind)) return fail(res, 400, "BAD_KIND", "kind must be MOCK | HTTP_API | SELF_HOSTED");
      if (b.supportedTypes && (!Array.isArray(b.supportedTypes) || b.supportedTypes.some((t: string) => !TRY_ON_TYPES.includes(t as any)))) {
        return fail(res, 400, "BAD_TYPES", "supportedTypes must be a subset of APPAREL|BEAUTY|SURFACE");
      }
      const row = await db.tryOnProvider.create({
        data: {
          key: String(b.key).toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
          name: String(b.name),
          kind: b.kind,
          baseUrl: b.baseUrl ?? null,
          authType: b.authType ?? "NONE",
          supportedTypes: b.supportedTypes ?? ["APPAREL"],
          priority: Number.isInteger(b.priority) ? b.priority : 100,
          isActive: b.isActive !== false,
          fallbackProviderId: b.fallbackProviderId ?? null,
          timeoutMs: Number.isInteger(b.timeoutMs) ? b.timeoutMs : 30_000,
          mockConfig: b.mockConfig ?? null,
        },
      });
      await audit(db, actorOf(req), "TRY_ON_PROVIDER_CREATE", "TryOnProvider", row.id, null, { key: row.key, kind: row.kind, isActive: row.isActive });
      ok(res, maskProvider({ ...row, credentials: [] }), 201);
    } catch (e: any) {
      if (e?.code === "P2002") return fail(res, 409, "DUPLICATE_KEY", "A provider with that key already exists");
      fail(res, 500, "INTERNAL", e.message);
    }
  });

  router.patch("/providers/:id", async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = await db.tryOnProvider.findUnique({ where: { id } });
      if (!existing) return fail(res, 404, "NOT_FOUND", "Provider not found");
      const b = req.body ?? {};
      const data: Record<string, unknown> = {};
      for (const k of ["name", "baseUrl", "authType", "priority", "isActive", "fallbackProviderId", "timeoutMs", "mockConfig"] as const) {
        if (k in b) data[k] = b[k];
      }
      if ("supportedTypes" in b) {
        if (!Array.isArray(b.supportedTypes) || b.supportedTypes.some((t: string) => !TRY_ON_TYPES.includes(t as any))) {
          return fail(res, 400, "BAD_TYPES", "supportedTypes must be a subset of APPAREL|BEAUTY|SURFACE");
        }
        data.supportedTypes = b.supportedTypes;
      }
      if (data.fallbackProviderId === id) return fail(res, 400, "SELF_FALLBACK", "A provider cannot fall back to itself");
      const row = await db.tryOnProvider.update({ where: { id }, data });
      await audit(db, actorOf(req), "TRY_ON_PROVIDER_UPDATE", "TryOnProvider", id, existing, row);
      ok(res, maskProvider({ ...row, credentials: [] }));
    } catch (e: any) {
      fail(res, e?.code === "P2025" ? 404 : 500, e?.code === "P2025" ? "NOT_FOUND" : "INTERNAL", e.message);
    }
  });

  router.delete("/providers/:id", async (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = await db.tryOnProvider.findUnique({ where: { id }, include: { _count: { select: { renders: true } } } });
      if (!existing) return fail(res, 404, "NOT_FOUND", "Provider not found");
      // Renders reference providers with onDelete: Restrict — deactivate
      // instead of deleting when render history exists.
      if ((existing._count?.renders ?? 0) > 0) {
        const row = await db.tryOnProvider.update({ where: { id }, data: { isActive: false } });
        await audit(db, actorOf(req), "TRY_ON_PROVIDER_DEACTIVATE", "TryOnProvider", id, { isActive: true }, { isActive: false, reason: "has render history" });
        return ok(res, maskProvider({ ...row, credentials: [] }));
      }
      await db.tryOnProvider.delete({ where: { id } });
      await audit(db, actorOf(req), "TRY_ON_PROVIDER_DELETE", "TryOnProvider", id, existing, null);
      ok(res, { deleted: true });
    } catch (e: any) {
      fail(res, 500, "INTERNAL", e.message);
    }
  });

  router.put("/providers/:id/credentials", async (req, res) => {
    try {
      const id = String(req.params.id);
      const provider = await db.tryOnProvider.findUnique({ where: { id } });
      if (!provider) return fail(res, 404, "NOT_FOUND", "Provider not found");
      const b = req.body ?? {};
      const environment = b.environment === "SANDBOX" ? "SANDBOX" : "PRODUCTION";
      const existing = await db.tryOnProviderCredential.findUnique({ where: { providerId_environment: { providerId: id, environment } } });
      const oldMasked = existing
        ? { apiKey: existing.apiKey ? maskSecret(existing.apiKey) : null, apiSecret: existing.apiSecret ? "••••" : null, headerName: existing.headerName }
        : null;
      // Masked round-trips keep the stored ciphertext; only real values encrypt.
      const enc = (v: unknown) => (typeof v === "string" && v.length > 0 && !isMaskedSecret(v) ? encryptSecret(v) : undefined);
      const apiKey = enc(b.apiKey);
      const apiSecret = enc(b.apiSecret);
      const headerName = typeof b.headerName === "string" ? b.headerName : undefined;
      const data: Record<string, unknown> = {};
      if (apiKey !== undefined) data.apiKey = apiKey;
      if (apiSecret !== undefined) data.apiSecret = apiSecret;
      if (headerName !== undefined) data.headerName = headerName || null;
      if (b.isActive !== undefined) data.isActive = Boolean(b.isActive);
      const row = existing
        ? await db.tryOnProviderCredential.update({ where: { id: existing.id }, data })
        : await db.tryOnProviderCredential.create({ data: { providerId: id, environment, ...data } });
      await audit(db, actorOf(req), "TRY_ON_PROVIDER_CREDENTIALS", "TryOnProviderCredential", row.id, oldMasked, {
        providerId: id, environment, apiKey: row.apiKey ? maskSecret(row.apiKey) : null, apiSecret: row.apiSecret ? "••••" : null, headerName: row.headerName,
      });
      ok(res, { id: row.id, apiKey: row.apiKey ? maskSecret(row.apiKey) : null, apiSecret: row.apiSecret ? "••••" : null, headerName: row.headerName, isActive: row.isActive });
    } catch (e: any) {
      fail(res, e?.message?.includes("ENCRYPTION_KEY") ? 500 : 500, "CREDENTIAL_ERROR", e.message);
    }
  });

  router.post("/providers/:id/test", async (req, res) => {
    try {
      const id = String(req.params.id);
      const provider = await resolveTryOnProvider({ providerId: id }, db as any);
      if (!provider) return fail(res, 404, "NOT_FOUND", "Provider not found or inactive");
      const t0 = Date.now();
      // Cheap health probe: MOCK renders the sample image; unimplemented
      // kinds report their status without a network call.
      if (provider.adapter.kind === "MOCK") {
        const out = await provider.adapter.render(
          { reservationId: "provider-test", type: "APPAREL", productAsset: { r2Key: "", url: "" }, userPhoto: { r2Key: "", url: "" }, params: {} },
          provider.creds,
          AbortSignal.timeout(Math.min(provider.row.timeoutMs || 30_000, 30_000))
        );
        const okResult = "status" in out && out.status === "SUCCEEDED";
        return ok(res, { ok: okResult, kind: provider.adapter.kind, latencyMs: Date.now() - t0, detail: okResult ? "mock render succeeded" : (out as any).error });
      }
      ok(res, { ok: false, kind: provider.adapter.kind, latencyMs: Date.now() - t0, detail: "adapter not implemented in this phase" });
    } catch (e: any) {
      fail(res, 502, "PROVIDER_TEST_FAILED", e.message);
    }
  });

  // ── Category config ───────────────────────────────────────────────────
  router.get("/categories", async (_req, res) => {
    try {
      const cats = await db.category.findMany({
        orderBy: [{ parentId: "asc" }, { name: "asc" }],
        select: { id: true, name: true, parentId: true },
        take: 500,
      });
      const configs = await db.categoryTryOnConfig.findMany();
      const byCat = new Map(configs.map((c: any) => [c.categoryId, c]));
      ok(res, cats.map((c: any) => ({ ...c, tryOn: byCat.get(c.id) ?? null })));
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  router.put("/categories/:categoryId/try-on", async (req, res) => {
    try {
      const categoryId = String(req.params.categoryId);
      const cat = await db.category.findUnique({ where: { id: categoryId }, select: { id: true } });
      if (!cat) return fail(res, 404, "NOT_FOUND", "Category not found");
      const b = req.body ?? {};
      const tryOnType = b.tryOnType ? String(b.tryOnType).toUpperCase() : "APPAREL";
      if (!TRY_ON_TYPES.includes(tryOnType as any)) return fail(res, 400, "BAD_TYPE", "tryOnType must be APPAREL|BEAUTY|SURFACE");
      for (const pid of [b.providerId, b.fallbackProviderId]) {
        if (pid && !(await db.tryOnProvider.findUnique({ where: { id: String(pid) }, select: { id: true } }))) {
          return fail(res, 400, "BAD_PROVIDER", "providerId/fallbackProviderId must reference an existing provider");
        }
      }
      const assetPolicy = b.assetPolicy && typeof b.assetPolicy === "object" ? b.assetPolicy : { required: ["GARMENT_IMAGE"] };
      const data = {
        enabled: Boolean(b.enabled),
        tryOnType,
        providerId: b.providerId || null,
        fallbackProviderId: b.fallbackProviderId || null,
        freeTriesPerMonth: Number.isInteger(b.freeTriesPerMonth) && b.freeTriesPerMonth >= 0 ? b.freeTriesPerMonth : null,
        assetPolicy,
      };
      const existing = await db.categoryTryOnConfig.findUnique({ where: { categoryId } });
      const row = existing
        ? await db.categoryTryOnConfig.update({ where: { categoryId }, data })
        : await db.categoryTryOnConfig.create({ data: { categoryId, ...data } });
      await audit(db, actorOf(req), "TRY_ON_CATEGORY_CONFIG", "CategoryTryOnConfig", row.id, existing, row);
      ok(res, row);
    } catch (e: any) {
      fail(res, 500, "INTERNAL", e.message);
    }
  });

  // ── Settings ──────────────────────────────────────────────────────────
  router.get("/settings", async (_req, res) => {
    try {
      const defaults = await settings.getDefaults();
      const ovrRow = await db.setting.findUnique({ where: { key: "try_on.vendor_overrides" } });
      ok(res, { defaults, vendorOverrides: ovrRow?.value ?? {} });
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  router.put("/settings", async (req, res) => {
    try {
      const actor = actorOf(req);
      const b = req.body ?? {};
      const out: Record<string, unknown> = {};
      if ("defaults" in b) {
        const key = settings._keys.SETTINGS_KEY;
        const oldRow = await db.setting.findUnique({ where: { key } });
        const merged = await settings.putDefaults(b.defaults);
        await audit(db, actor, "TRY_ON_SETTINGS_UPDATE", "TryOnSetting", key, oldRow?.value ?? null, merged);
        out.defaults = merged;
      }
      if ("vendorOverrides" in b) {
        const key = settings._keys.OVERRIDES_KEY;
        const oldRow = await db.setting.findUnique({ where: { key } });
        const value = b.vendorOverrides && typeof b.vendorOverrides === "object" ? b.vendorOverrides : {};
        await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
        settings.invalidate();
        await audit(db, actor, "TRY_ON_VENDOR_OVERRIDES", "TryOnSetting", key, oldRow?.value ?? null, value);
        out.vendorOverrides = value;
      }
      ok(res, out);
    } catch (e: any) {
      fail(res, 500, "INTERNAL", e.message);
    }
  });

  router.get("/settings/history", async (req, res) => {
    try {
      const rows = await db.auditLog.findMany({
        where: { entity: { in: ["TryOnSetting", "TryOnProvider", "TryOnProviderCredential", "TryOnCategoryConfig", "TryOnWalletGrant"] } },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      ok(res, rows);
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  // ── Wallet grants ─────────────────────────────────────────────────────
  router.post("/wallets/grant", async (req, res) => {
    try {
      const b = req.body ?? {};
      const vendorId = String(b.vendorId ?? "");
      const amount = Number(b.credits);
      const pool = b.pool === "TEST" ? "TEST" : "WALLET";
      const note = String(b.note ?? "").slice(0, 500);
      const idempotencyKey = String(b.idempotencyKey ?? "").slice(0, 128);
      if (!vendorId || !idempotencyKey) return fail(res, 400, "BAD_REQUEST", "vendorId and idempotencyKey are required");
      if (!note) return fail(res, 400, "NOTE_REQUIRED", "A note is required for every grant (audit trail)");
      const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true, storeName: true } });
      if (!vendor) return fail(res, 404, "NOT_FOUND", "Vendor not found");
      const entry = await credits.grantCredits({
        pool, amount, vendorId, idempotencyKey,
        actorUserId: actorOf(req).userId, note,
      });
      await audit(db, actorOf(req), "TRY_ON_WALLET_GRANT", "TryOnWalletGrant", entry.id, null, { vendorId, pool, amount, note });
      ok(res, entry, 201);
    } catch (e: any) {
      const msg = e.message ?? "";
      if (msg.includes("positive integer")) return fail(res, 400, "BAD_AMOUNT", msg);
      fail(res, 500, "INTERNAL", msg);
    }
  });

  router.get("/vendors/:vendorId/wallet", async (req, res) => {
    try {
      const vendorId = String(req.params.vendorId);
      const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true, storeName: true } });
      if (!vendor) return fail(res, 404, "NOT_FOUND", "Vendor not found");
      const out: Record<string, unknown> = { vendor };
      for (const pool of ["PLAN", "WALLET", "TEST"] as const) {
        const periodKey = pool === "PLAN" ? undefined : "ALL";
        const [ledger, held] = await Promise.all([
          credits.ledgerBalance({ pool, vendorId, periodKey: periodKey ?? tryOnMonthKey() }),
          credits.heldCredits({ pool, vendorId, periodKey: periodKey ?? tryOnMonthKey() }),
        ]);
        out[pool.toLowerCase()] = { ledger, held, available: ledger - held };
      }
      const recent = await db.tryOnCreditLedger.findMany({
        where: { vendorId },
        orderBy: { createdAt: "desc" },
        take: 25,
      });
      out.recentEntries = recent;
      ok(res, out);
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  // ── Usage + ops ───────────────────────────────────────────────────────
  router.get("/usage", async (req, res) => {
    try {
      const { from, to, groupBy = "day" } = req.query as Record<string, string>;
      const where: Record<string, unknown> = {};
      if (from || to) {
        where.createdAt = { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) };
      }
      const entries = await db.tryOnCreditLedger.findMany({ where, orderBy: { createdAt: "asc" }, take: 5000 });
      const reservations = await db.tryOnReservation.findMany({ where, orderBy: { createdAt: "asc" }, take: 5000 });
      const key = (d: Date) => (groupBy === "vendor" ? "vendorId" : groupBy === "type" ? "tryOnType" : groupBy === "pool" ? "pool" : "day");
      const bucket = (r: any) => {
        if (key(where as any) === "vendorId" || groupBy === "vendor") return r.vendorId ?? "platform";
        if (groupBy === "type") return r.tryOnType ?? r.pool ?? "unknown";
        if (groupBy === "pool") return r.pool ?? "unknown";
        return r.createdAt.toISOString().slice(0, 10);
      };
      const agg = new Map<string, { credits: number; count: number }>();
      for (const r of reservations) {
        const k = bucket(r);
        const cur = agg.get(k) ?? { credits: 0, count: 0 };
        cur.count += 1;
        cur.credits += r.credits ?? 0;
        agg.set(k, cur);
      }
      const byStatus = new Map<string, number>();
      for (const r of reservations) byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
      ok(res, {
        totals: { reservations: reservations.length, credits: reservations.reduce((s: number, r: { credits: number | null }) => s + (r.credits ?? 0), 0) },
        byStatus: Object.fromEntries(byStatus),
        grouped: Object.fromEntries([...agg.entries()].map(([k, v]) => [k, v])),
        ledgerEntries: entries.length,
      });
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  router.get("/reservations", async (req, res) => {
    try {
      const { status, vendorId, take = "50" } = req.query as Record<string, string>;
      const where: Record<string, unknown> = {};
      if (status) where.status = status;
      if (vendorId) where.vendorId = vendorId;
      const rows = await db.tryOnReservation.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: Math.min(200, Number(take) || 50),
      });
      ok(res, rows);
    } catch (e) { fail(res, 500, "INTERNAL", (e as Error).message); }
  });

  return router;
}

function tryOnMonthKey(): string {
  const d = new Date(Date.now() + 6 * 3_600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
