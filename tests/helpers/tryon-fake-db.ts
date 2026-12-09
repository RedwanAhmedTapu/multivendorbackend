// tests/helpers/tryon-fake-db.ts
//
// Shared in-memory FakeDb for try-on tests + the standard fixtures
// (product/category/asset/provider/settings/services/jobs). Extracted from
// try-on-flow.test.ts so the atomicity suite can reuse them.
//
// $transaction semantics: snapshots the mutable stores and restores them if
// the callback throws — the same all-or-nothing contract Prisma gives, so
// tests can prove atomicity (a mid-transaction failure must roll back).

import { randomUUID } from "node:crypto";
import { createTryOnSettingsService, TRY_ON_DEFAULTS } from "../../src/modules/try-on/settings.service.ts";
import { createTryOnCreditsService } from "../../src/modules/try-on/credits.service.ts";
import { createTryOnPhotosService } from "../../src/modules/try-on/photos.service.ts";
import { createTryOnReservationsService } from "../../src/modules/try-on/reservations.service.ts";
import { createTryOnJobs } from "../../src/modules/try-on/render-worker.ts";
import { tryOnPeriodKey } from "../../src/modules/try-on/try-on.periods.ts";

function isDate(v: unknown): v is Date {
  return v instanceof Date;
}

function cmpVal(a: any, b: any): number {
  const av = isDate(a) ? a.getTime() : a;
  const bv = isDate(b) ? b.getTime() : b;
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function match(row: any, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    const rv = row?.[k];
    if (v !== null && typeof v === "object" && !isDate(v) && !Array.isArray(v)) {
      const w = v as Record<string, unknown>;
      if ("in" in w) {
        if (!(w.in as unknown[]).some((x) => cmpVal(rv, x) === 0)) return false;
        continue;
      }
      if ("notIn" in w) {
        if ((w.notIn as unknown[]).some((x) => cmpVal(rv, x) === 0)) return false;
        continue;
      }
      if ("not" in w) {
        const nv = w.not;
        if (nv === null) {
          if (rv === null || rv === undefined) return false;
          continue;
        }
      }
      let ok = true;
      for (const op of ["gte", "gt", "lte", "lt"] as const) {
        if (op in w) {
          const c = cmpVal(rv, w[op]);
          if (op === "gte" && c < 0) ok = false;
          if (op === "gt" && c <= 0) ok = false;
          if (op === "lte" && c > 0) ok = false;
          if (op === "lt" && c >= 0) ok = false;
        }
      }
      if (!ok) return false;
      continue;
    }
    if (isDate(v) || isDate(rv)) {
      if (cmpVal(rv, v) !== 0) return false;
      continue;
    }
    if (rv !== v) return false;
  }
  return true;
}

export class FakeDb {
  settingsRows = new Map<string, any>();
  products = new Map<string, any>();
  categories = new Map<string, any>();
  catConfigs = new Map<string, any>(); // by categoryId
  assets: any[] = [];
  photos = new Map<string, any>();
  reservations = new Map<string, any>();
  renders = new Map<string, any>();
  ledger: any[] = [];
  providers = new Map<string, any>();
  now = new Date("2026-12-15T10:00:00Z"); // Dhaka month 2026-12

  private id() {
    return randomUUID();
  }

  setting = {
    findUnique: async ({ where }: any) => this.settingsRows.get(where.key) ?? null,
    upsert: async ({ where, update, create }: any) => {
      const row = { ...(this.settingsRows.get(where.key) ?? {}), ...update, ...(create.key ? { key: create.key } : {}) };
      const value = update.value ?? create.value;
      this.settingsRows.set(where.key, { key: where.key, value });
      return row;
    },
  };

  product = {
    findUnique: async ({ where }: any) => this.products.get(where.id) ?? null,
  };
  category = {
    findUnique: async ({ where }: any) => {
      const c = this.categories.get(where.id);
      return c ? { id: c.id, parentId: c.parentId ?? null } : null;
    },
  };
  categoryTryOnConfig = {
    findMany: async ({ where }: any) => {
      const ids = (where?.categoryId?.in ?? []) as string[];
      return ids.map((id) => this.catConfigs.get(id)).filter(Boolean);
    },
  };
  productTryOnAsset = {
    findMany: async ({ where }: any) => this.assets.filter((a) => match(a, where)),
    findFirst: async ({ where }: any) => this.assets.filter((a) => match(a, where)).sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0))[0] ?? null,
  };
  userTryOnPhoto = {
    create: async ({ data }: any) => {
      const row = { deletedAt: null, createdAt: this.now, ...data };
      this.photos.set(row.id, row);
      return row;
    },
    findUnique: async ({ where }: any) => [...this.photos.values()].find((p) => p.id === where.id) ?? null,
    findFirst: async ({ where }: any) => [...this.photos.values()].find((p) => match(p, where)) ?? null,
    update: async ({ where, data }: any) => {
      const p = this.photos.get(where.id);
      Object.assign(p, data);
      return p;
    },
    updateMany: async ({ where, data }: any) => {
      let n = 0;
      for (const p of this.photos.values()) if (match(p, where)) { Object.assign(p, data); n++; }
      return { count: n };
    },
    findMany: async ({ where, take }: any) => [...this.photos.values()].filter((p) => match(p, where)).slice(0, take ?? 100),
  };
  tryOnProvider = {
    findUnique: async ({ where }: any) => {
      const p = this.providers.get(where.id);
      return p ? { ...p, credentials: [] } : null;
    },
  };
  tryOnReservation = {
    create: async ({ data }: any) => {
      if ([...this.reservations.values()].some((r) => r.idempotencyKey === data.idempotencyKey)) {
        const e: any = new Error("unique"); e.code = "P2002"; throw e;
      }
      const row = {
        providerJobId: null, failureReason: null, confirmedAt: null, refundedAt: null,
        createdAt: this.now, updatedAt: this.now, heldAt: this.now,
        ...data,
      };
      this.reservations.set(row.id, row);
      return row;
    },
    findUnique: async ({ where }: any) => [...this.reservations.values()].find((r) => match(r, where)) ?? null,
    findFirst: async ({ where }: any) => [...this.reservations.values()].find((r) => match(r, where)) ?? null,
    findMany: async ({ where, take, orderBy }: any) => {
      let rows = [...this.reservations.values()].filter((r) => match(r, where));
      if (orderBy?.createdAt === "asc") rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return rows.slice(0, take ?? 100);
    },
    count: async ({ where }: any) => [...this.reservations.values()].filter((r) => match(r, where)).length,
    update: async ({ where, data }: any) => {
      const r = this.reservations.get(where.id);
      Object.assign(r, data, { updatedAt: this.now });
      return r;
    },
    updateMany: async ({ where, data }: any) => {
      let n = 0;
      for (const r of this.reservations.values()) if (match(r, where)) { Object.assign(r, data, { updatedAt: this.now }); n++; }
      return { count: n };
    },
    aggregate: async ({ where, _sum }: any) => {
      const rows = [...this.reservations.values()].filter((r) => match(r, where));
      const key = Object.keys(_sum ?? {})[0] as "credits";
      return { _sum: { [key]: rows.reduce((s, r) => s + (r[key] ?? 0), 0) } };
    },
  };
  tryOnRender = {
    create: async ({ data }: any) => {
      const row = {
        id: this.id(), providerJobId: null, resultKey: null, resultThumbKey: null,
        latencyMs: null, error: null, createdAt: this.now, updatedAt: this.now,
        ...data,
      };
      this.renders.set(row.id, row);
      return row;
    },
    findUnique: async ({ where }: any) => [...this.renders.values()].find((r) => match(r, where)) ?? null,
    findMany: async ({ where, take, orderBy }: any) => {
      let rows = [...this.renders.values()].filter((r) => match(r, where));
      if (orderBy?.createdAt === "asc") rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return rows.slice(0, take ?? 100);
    },
    update: async ({ where, data }: any) => {
      const r = this.renders.get(where.id);
      Object.assign(r, data, { updatedAt: this.now });
      return r;
    },
    updateMany: async ({ where, data }: any) => {
      let n = 0;
      for (const r of this.renders.values()) if (match(r, where)) { Object.assign(r, data, { updatedAt: this.now }); n++; }
      return { count: n };
    },
  };
  tryOnCreditLedger = {
    create: async ({ data }: any) => {
      if (this.ledger.some((l) => l.idempotencyKey === data.idempotencyKey)) {
        const e: any = new Error("unique"); e.code = "P2002"; throw e;
      }
      const row = { id: this.id(), createdAt: this.now, ...data };
      this.ledger.push(row);
      return row;
    },
    createMany: async ({ data, skipDuplicates }: any) => {
      let count = 0;
      for (const d of data) {
        if (this.ledger.some((l) => l.idempotencyKey === d.idempotencyKey)) {
          if (!skipDuplicates) { const e: any = new Error("unique"); e.code = "P2002"; throw e; }
          continue;
        }
        this.ledger.push({ id: this.id(), createdAt: this.now, ...d });
        count++;
      }
      return { count };
    },
    findUnique: async ({ where }: any) => this.ledger.find((l) => l.idempotencyKey === where.idempotencyKey) ?? null,
    aggregate: async ({ where, _sum }: any) => {
      const rows = this.ledger.filter((l) => match(l, where));
      return { _sum: { delta: rows.reduce((s, l) => s + (l.delta ?? 0), 0) } };
    },
    findMany: async ({ where, take }: any) => this.ledger.filter((l) => match(l, where)).slice(0, take ?? 100),
  };

  /**
   * Transactional $transaction: shallow-snapshot every mutable store before
   * running fn and restore on throw — mirrors Prisma's all-or-nothing
   * semantics closely enough to prove atomic write sequences.
   */
  $transaction = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    const snap = {
      reservations: new Map([...this.reservations.entries()].map(([k, v]) => [k, { ...v }])),
      renders: new Map([...this.renders.entries()].map(([k, v]) => [k, { ...v }])),
      ledger: this.ledger.map((l) => ({ ...l })),
      photos: new Map([...this.photos.entries()].map(([k, v]) => [k, { ...v }])),
    };
    try {
      return await fn(this);
    } catch (err) {
      this.reservations = snap.reservations;
      this.renders = snap.renders;
      this.ledger = snap.ledger;
      this.photos = snap.photos;
      throw err;
    }
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────

export const USER = "user-1";
export const VENDOR = "vendor-1";
export const PRODUCT = "prod-1";
export const CATEGORY = "cat-1";
export const PROVIDER = "prov-mock";
export const NOW = new Date("2026-12-15T10:00:00Z");
export const MONTH = tryOnPeriodKey(true, NOW); // "2026-12"

export function makeDb(opts: { planCredits?: number | null; mockConfig?: any; userFreePerMonth?: number } = {}) {
  const db = new FakeDb();
  db.now = NOW;
  db.products.set(PRODUCT, { id: PRODUCT, vendorId: VENDOR, categoryId: CATEGORY, deletedAt: null, name: "Dress" });
  db.categories.set(CATEGORY, { id: CATEGORY, parentId: null });
  db.catConfigs.set(CATEGORY, {
    id: "cfg-1", categoryId: CATEGORY, enabled: true, tryOnType: "APPAREL",
    providerId: PROVIDER, fallbackProviderId: null, freeTriesPerMonth: null,
    assetPolicy: { required: ["GARMENT_IMAGE"] },
  });
  db.assets.push({
    id: "asset-1", productId: PRODUCT, assetType: "GARMENT_IMAGE", status: "READY",
    r2Key: "try-on/assets/dress.webp", mimeType: "image/webp", meta: { garmentView: "front" },
    createdAt: NOW,
  });
  db.providers.set(PROVIDER, {
    id: PROVIDER, key: "mock", name: "Mock", kind: "MOCK", isActive: true,
    supportedTypes: ["APPAREL"], fallbackProviderId: null, timeoutMs: 30_000,
    mockConfig: opts.mockConfig ?? {},
  });
  const settings = createTryOnSettingsService(db as any, { now: () => db.now.getTime() });
  void settings.putDefaults({
    ...TRY_ON_DEFAULTS,
    userFreePerMonth: opts.userFreePerMonth ?? 3,
    costs: { APPAREL: 1 },
  });
  return { db, settings };
}

export function makePhoto(db: FakeDb, userId = USER) {
  const photo = {
    id: `photo-${randomUUID().slice(0, 8)}`, userId, r2Key: `try-on/photos/${userId}/x.webp`,
    mimeType: "image/webp", bytes: 100, width: 100, height: 100,
    consentVersion: "v1", consentAt: NOW,
    expiresAt: new Date(NOW.getTime() + 24 * 3_600_000), deletedAt: null,
  };
  db.photos.set(photo.id, photo);
  return photo;
}

export function makeServices(db: FakeDb, settings: any, opts: { planCredits?: number | null; allowed?: boolean } = {}) {
  const credits = createTryOnCreditsService(db as any);
  const photos = createTryOnPhotosService(db as any, settings, {
    put: async () => {}, del: async () => {}, presign: async (k: string) => `https://signed.test/${k}`,
  }, { now: () => db.now, processImage: async () => ({ data: Buffer.from("webp"), width: 10, height: 10 }) });
  const entitlement = async () => ({
    allowed: opts.allowed ?? true,
    granted: true,
    reason: null,
    monitor: false,
    limits: { credits: opts.planCredits === undefined ? 5 : opts.planCredits },
  });
  const reservations = createTryOnReservationsService({
    db: db as any,
    credits,
    settings,
    entitlementFor: entitlement,
    now: () => db.now,
    onReserved: () => {},
  });
  return { credits, photos, reservations };
}

export function makeJobs(db: FakeDb, settings: any, credits: any, photos: any) {
  return createTryOnJobs({
    db: db as any,
    settings,
    credits,
    photos: { sweepExpired: photos.sweepExpired },
    presign: async (k: string) => `https://signed.test/${k}`,
    putObject: async () => {},
    deleteObject: async () => {},
    now: () => db.now,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
}
