// src/modules/try-on/settings.service.ts
//
// Admin-configurable try-on defaults, stored in the `settings` table as
// JSON under key "try_on.defaults" (Setting model, schema.prisma:3853).
// Per-vendor shopper overrides live under "try_on.vendor_overrides".
// Nothing about pricing, free tries, budgets, TTLs or rate limits is
// hardcoded — every consumer reads through getTryOnSettings() which merges
// stored JSON over DEFAULTS. Cached briefly; admin writes invalidate.

export interface TryOnRateLimits {
  configPerMinPerIp: number;
  photosPerHourPerUser: number;
  photosPerHourPerIp: number;
  reservationsPerHourPerUser: number;
  reservationsPerHourPerIp: number;
}

export interface TryOnDefaults {
  enabledTypes: string[]; // e.g. ["APPAREL"]
  costs: Record<string, number>; // credits per try-on type
  userFreeEnabled: boolean;
  userFreePerMonth: number;
  platformMonthlyBudgetCredits: number; // 0 = unlimited platform spend
  photoRetentionHours: number;
  resultRetentionHours: number;
  reservationTtlMinutes: number;
  renderTimeoutMs: number;
  rateLimits: TryOnRateLimits;
  planCreditRollover: boolean; // unused plan credits roll into next month (default false)
  consentVersion: string;
}

export const TRY_ON_DEFAULTS: TryOnDefaults = {
  enabledTypes: ["APPAREL"],
  costs: { APPAREL: 1 },
  userFreeEnabled: true,
  userFreePerMonth: 3,
  platformMonthlyBudgetCredits: 5000,
  photoRetentionHours: 24,
  resultRetentionHours: 24,
  reservationTtlMinutes: 10,
  renderTimeoutMs: 120_000,
  rateLimits: {
    configPerMinPerIp: 60,
    photosPerHourPerUser: 10,
    photosPerHourPerIp: 30,
    reservationsPerHourPerUser: 20,
    reservationsPerHourPerIp: 60,
  },
  planCreditRollover: false,
  consentVersion: "v1",
};

export interface VendorTryOnOverride {
  userFreeTriesPerMonth?: number;
}

const SETTINGS_KEY = "try_on.defaults";
const OVERRIDES_KEY = "try_on.vendor_overrides";
const CACHE_TTL_MS = 30_000;

interface SettingsDb {
  setting: {
    findUnique(args: { where: { key: string } }): Promise<{ value: unknown } | null>;
    upsert(args: { where: { key: string }; update: { value: unknown }; create: { key: string; value: unknown } }): Promise<unknown>;
  };
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function mergeDefaults(raw: unknown): TryOnDefaults {
  const r = asObject(raw);
  const d = TRY_ON_DEFAULTS;
  const costs = { ...d.costs, ...asObject(r.costs) } as Record<string, number>;
  for (const [k, v] of Object.entries(costs)) if (!Number.isInteger(v) || (v as number) < 0) costs[k] = d.costs[k] ?? 1;
  const rl = { ...d.rateLimits, ...asObject(r.rateLimits) } as TryOnRateLimits;
  for (const k of Object.keys(d.rateLimits) as (keyof TryOnRateLimits)[]) {
    if (!Number.isInteger(rl[k]) || rl[k] < 1) rl[k] = d.rateLimits[k];
  }
  return {
    enabledTypes: Array.isArray(r.enabledTypes) && r.enabledTypes.every((t) => typeof t === "string") && (r.enabledTypes as string[]).length > 0
      ? (r.enabledTypes as string[])
      : [...d.enabledTypes],
    costs,
    userFreeEnabled: typeof r.userFreeEnabled === "boolean" ? r.userFreeEnabled : d.userFreeEnabled,
    userFreePerMonth: Number.isInteger(r.userFreePerMonth) && (r.userFreePerMonth as number) >= 0 ? (r.userFreePerMonth as number) : d.userFreePerMonth,
    platformMonthlyBudgetCredits:
      Number.isInteger(r.platformMonthlyBudgetCredits) && (r.platformMonthlyBudgetCredits as number) >= 0
        ? (r.platformMonthlyBudgetCredits as number)
        : d.platformMonthlyBudgetCredits,
    photoRetentionHours: Number.isInteger(r.photoRetentionHours) && (r.photoRetentionHours as number) >= 1 ? (r.photoRetentionHours as number) : d.photoRetentionHours,
    resultRetentionHours: Number.isInteger(r.resultRetentionHours) && (r.resultRetentionHours as number) >= 1 ? (r.resultRetentionHours as number) : d.resultRetentionHours,
    reservationTtlMinutes: Number.isInteger(r.reservationTtlMinutes) && (r.reservationTtlMinutes as number) >= 1 ? (r.reservationTtlMinutes as number) : d.reservationTtlMinutes,
    renderTimeoutMs: Number.isInteger(r.renderTimeoutMs) && (r.renderTimeoutMs as number) >= 1000 ? (r.renderTimeoutMs as number) : d.renderTimeoutMs,
    rateLimits: rl,
    planCreditRollover: typeof r.planCreditRollover === "boolean" ? r.planCreditRollover : d.planCreditRollover,
    consentVersion: typeof r.consentVersion === "string" && r.consentVersion ? r.consentVersion : d.consentVersion,
  };
}

export function createTryOnSettingsService(db: SettingsDb, opts: { now?: () => number; cacheTtlMs?: number } = {}) {
  const now = opts.now ?? Date.now;
  const ttl = opts.cacheTtlMs ?? CACHE_TTL_MS;
  let cache: { at: number; defaults: TryOnDefaults; overrides: Record<string, VendorTryOnOverride> } | null = null;

  async function load() {
    if (cache && now() - cache.at < ttl) return cache;
    const [defRow, ovrRow] = await Promise.all([
      db.setting.findUnique({ where: { key: SETTINGS_KEY } }),
      db.setting.findUnique({ where: { key: OVERRIDES_KEY } }),
    ]);
    cache = {
      at: now(),
      defaults: mergeDefaults(defRow?.value),
      overrides: asObject(ovrRow?.value) as Record<string, VendorTryOnOverride>,
    };
    return cache;
  }

  return {
    async getDefaults(): Promise<TryOnDefaults> {
      return (await load()).defaults;
    },
    async getVendorOverride(vendorId: string): Promise<VendorTryOnOverride | null> {
      const o = (await load()).overrides;
      return o[vendorId] ?? null;
    },
    /** Effective per-user free-try limit for tries on a given vendor's products. */
    async effectiveUserFreeLimit(vendorId: string): Promise<number> {
      const { defaults, overrides } = await load();
      const o = overrides[vendorId]?.userFreeTriesPerMonth;
      return Number.isInteger(o) && (o as number) >= 0 ? (o as number) : defaults.userFreePerMonth;
    },
    async putDefaults(value: unknown, actorUserId?: string | null) {
      const merged = mergeDefaults(value);
      await db.setting.upsert({ where: { key: SETTINGS_KEY }, update: { value: merged }, create: { key: SETTINGS_KEY, value: merged } });
      cache = null;
      return merged;
    },
    invalidate() {
      cache = null;
    },
    _keys: { SETTINGS_KEY, OVERRIDES_KEY },
  };
}

export type TryOnSettingsService = ReturnType<typeof createTryOnSettingsService>;
