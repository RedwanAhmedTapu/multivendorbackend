// src/modules/courier/rate-limit/rate-limit.service.ts
//
// Binds the in-memory limiter to persisted settings and to the request
// context. Every courier HTTP call in this backend goes through
// `runProviderCall`, so sync, connection tests, quotes, bookings, pickup
// creation and status polling share one queue per (provider, environment).
//
// Settings storage: the existing `platform_settings` key/value table — no
// migration. Key: courier.rate_limits.<providerId>.<ENVIRONMENT>, value: JSON.
//
// Multi-instance note: settings are shared (DB), counters are not (memory).
// Running N backend instances yields up to N× the configured request rate
// until a DB-backed counter table exists. Redis is deliberately not used.

import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "../../../config/prisma.ts";
import type { ProviderEnvironment } from "../providers/adapter.types.ts";
import {
  type ProviderRateLimitSettings,
  type ProviderRateLimitView,
  type ProviderCallPriority,
  RateLimitProviderNotFoundError,
  RateLimitSettingsError,
  PRIORITY_RANK,
} from "./rate-limit.types.ts";
import {
  ProviderRateLimiter,
  limiterKey,
  systemClock,
  type LimiterClock,
} from "./rate-limit.limiter.ts";

/**
 * Consciously conservative PLACEHOLDERS — not the couriers' official limits.
 * Replace them per provider/environment once the provider docs are confirmed.
 */
export const DEFAULT_RATE_LIMIT_SETTINGS: ProviderRateLimitSettings = {
  maxRequestsPerMinute: 20,
  minGapMs: 1_000,
  maxConcurrent: 1,
};

const SETTINGS_PREFIX = "courier.rate_limits";
const CACHE_TTL_MS = 30_000;
const MIN_PER_MINUTE = 1;
const MAX_PER_MINUTE = 600;
const MAX_MIN_GAP_MS = 600_000;
const MAX_CONCURRENT_CAP = 10;

/**
 * Test-harness shortcuts are doubly opt-in: node:test must set
 * NODE_TEST_CONTEXT and the process must not be a production build.
 * NODE_ENV=production always gets the real (cached, background) settings read
 * and the unref'd production timers.
 */
export function isTestHarness(): boolean {
  return !!process.env.NODE_TEST_CONTEXT && process.env.NODE_ENV !== "production";
}

/**
 * node:test suites run without a database or an injected settings reader.
 * The limiter's wait timers are unref'd (server shutdown must not block on
 * them), so a test worker that has nothing else pending drains before a
 * placeholder 1 s gap elapses and the run is cancelled. Keep the limiter in
 * the path — ordering is still exercised — but without an artificial delay.
 */
const TEST_HARNESS_SETTINGS: ProviderRateLimitSettings = {
  maxRequestsPerMinute: 600,
  minGapMs: 0,
  maxConcurrent: 10,
};

/**
 * Chosen per timer, not at import, so NODE_ENV is honoured at runtime: a test
 * process needs ordinary (ref'd) timers or a 429 cooldown would cancel the
 * test; production keeps the unref'd ones.
 */
const harnessAwareClock: LimiterClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) =>
    isTestHarness() ? setTimeout(fn, ms) : systemClock.setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as any),
};

export const providerLimiter = new ProviderRateLimiter({
  clock: harnessAwareClock,
  defaults: DEFAULT_RATE_LIMIT_SETTINGS,
});

const settingsKey = (providerId: string, environment: ProviderEnvironment): string =>
  `${SETTINGS_PREFIX}.${providerId}.${environment}`;

interface CachedSettings {
  settings: ProviderRateLimitSettings;
  fromStore: boolean;
  loadedAt: number;
}

const cache = new Map<string, CachedSettings>();
const refreshing = new Set<string>();

/**
 * Settings source. Production reads `platform_settings`; the test suite swaps
 * in an in-memory reader so no database or network is involved.
 */
let settingsReader: ((key: string) => Promise<{ value: string } | null>) | null = null;

export function setRateLimitSettingsReaderForTests(
  reader: ((key: string) => Promise<{ value: string } | null>) | null,
): void {
  settingsReader = reader;
  cache.clear();
}

const priorityStore = new AsyncLocalStorage<ProviderCallPriority>();

/** Runs `fn` with a call priority that nested provider calls inherit. */
export function withProviderPriority<T>(priority: ProviderCallPriority, fn: () => T): T {
  return priorityStore.run(priority, fn);
}

export function currentProviderPriority(): ProviderCallPriority | null {
  return priorityStore.getStore() ?? null;
}

function normalizeEnvironment(value: unknown): ProviderEnvironment {
  return String(value ?? "").trim().toUpperCase() === "PRODUCTION"
    ? "PRODUCTION"
    : "SANDBOX";
}

function parseStoredSettings(raw: string | null | undefined): ProviderRateLimitSettings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const out = validateSettings(parsed, null);
    return out;
  } catch {
    return null;
  }
}

function asWholeNumber(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new RateLimitSettingsError(`${label} must be a whole number`);
  }
  return n;
}

/** Validates a full settings payload (all three fields required). */
export function validateSettings(
  input: unknown,
  base: ProviderRateLimitSettings | null,
): ProviderRateLimitSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RateLimitSettingsError("Rate limit settings must be an object");
  }
  const raw = input as Record<string, unknown>;
  const merged = { ...(base ?? DEFAULT_RATE_LIMIT_SETTINGS), ...raw };
  const maxRequestsPerMinute = asWholeNumber(merged.maxRequestsPerMinute, "maxRequestsPerMinute");
  const minGapMs = asWholeNumber(merged.minGapMs, "minGapMs");
  const maxConcurrent = asWholeNumber(merged.maxConcurrent, "maxConcurrent");
  if (maxRequestsPerMinute < MIN_PER_MINUTE || maxRequestsPerMinute > MAX_PER_MINUTE) {
    throw new RateLimitSettingsError(
      `maxRequestsPerMinute must be between ${MIN_PER_MINUTE} and ${MAX_PER_MINUTE}`,
    );
  }
  if (minGapMs < 0 || minGapMs > MAX_MIN_GAP_MS) {
    throw new RateLimitSettingsError(`minGapMs must be between 0 and ${MAX_MIN_GAP_MS}`);
  }
  if (maxConcurrent < 1 || maxConcurrent > MAX_CONCURRENT_CAP) {
    throw new RateLimitSettingsError(
      `maxConcurrent must be between 1 and ${MAX_CONCURRENT_CAP}`,
    );
  }
  return { maxRequestsPerMinute, minGapMs, maxConcurrent };
}

async function loadSettings(
  providerId: string,
  environment: ProviderEnvironment,
): Promise<CachedSettings> {
  const key = settingsKey(providerId, environment);
  const cached = cache.get(key);
  const now = Date.now();
  if (cached && now - cached.loadedAt < CACHE_TTL_MS) return cached;

  let fromStore = false;
  let settings = { ...DEFAULT_RATE_LIMIT_SETTINGS };
  try {
    const row = settingsReader
      ? await settingsReader(key)
      : await prisma.platformSettings.findUnique({ where: { key } });
    const parsed = parseStoredSettings(row?.value);
    if (parsed) {
      settings = parsed;
      fromStore = true;
    }
  } catch {
    // A missing table/row or a transient DB error must not block provider
    // calls — the placeholder defaults still apply.
  }

  const entry: CachedSettings = { settings, fromStore, loadedAt: now };
  cache.set(key, entry);
  applyToLimiter(providerId, environment, settings);
  return entry;
}

function applyToLimiter(
  providerId: string,
  environment: ProviderEnvironment,
  settings: ProviderRateLimitSettings,
): void {
  const key = limiterKey(providerId, environment);
  const current = providerLimiter.settingsOf(key);
  if (
    current.maxRequestsPerMinute !== settings.maxRequestsPerMinute ||
    current.minGapMs !== settings.minGapMs ||
    current.maxConcurrent !== settings.maxConcurrent
  ) {
    providerLimiter.configure(key, settings);
  }
}

/**
 * Settings for one provider call. A database round trip never sits in front of
 * a customer-facing provider call: when the cache is cold we start with the
 * last known (or placeholder) limits and refresh in the background.
 *
 * DB-free test suites (node:test + NODE_ENV !== "production") must never open
 * a Prisma query, so the background refresh is skipped there unless a reader
 * was injected explicitly. A production build always uses the real read.
 */
async function settingsForCall(
  providerId: string,
  environment: ProviderEnvironment,
): Promise<ProviderRateLimitSettings> {
  const key = settingsKey(providerId, environment);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
    applyToLimiter(providerId, environment, cached.settings);
    return cached.settings;
  }

  if (settingsReader) return (await loadSettings(providerId, environment)).settings;

  if (isTestHarness()) {
    applyToLimiter(providerId, environment, TEST_HARNESS_SETTINGS);
    return TEST_HARNESS_SETTINGS;
  }

  const fallback = cached?.settings ?? DEFAULT_RATE_LIMIT_SETTINGS;
  applyToLimiter(providerId, environment, fallback);

  if (!refreshing.has(key)) {
    refreshing.add(key);
    void loadSettings(providerId, environment)
      .catch(() => {})
      .finally(() => refreshing.delete(key));
  }
  return fallback;
}

/**
 * The single gate for courier provider network calls. `priority` defaults to
 * whatever context is active (sync/test/booking) and finally to QUOTE.
 */
export async function runProviderCall<T>(
  params: {
    providerId: string;
    environment: string;
    priority?: ProviderCallPriority;
    label?: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (!params.providerId) return fn();
  const environment = normalizeEnvironment(params.environment);
  await settingsForCall(params.providerId, environment);
  const priority = params.priority ?? currentProviderPriority() ?? "QUOTE";
  return providerLimiter.run(limiterKey(params.providerId, environment), PRIORITY_RANK[priority], fn);
}

export async function rateLimitView(
  provider: { id: string; slug: string; displayName?: string | null; name?: string | null; logo?: string | null },
  environmentInput: unknown,
): Promise<ProviderRateLimitView> {
  const environment = normalizeEnvironment(environmentInput);
  const entry = await loadSettings(provider.id, environment);
  return {
    providerId: provider.id,
    slug: provider.slug,
    displayName: provider.displayName ?? provider.name ?? provider.slug,
    logo: provider.logo ?? null,
    environment,
    usingDefaults: !entry.fromStore,
    ...providerLimiter.snapshot(limiterKey(provider.id, environment)),
  };
}

export async function updateRateLimitSettings(
  provider: { id: string; slug: string; displayName?: string | null; name?: string | null; logo?: string | null },
  environmentInput: unknown,
  input: unknown,
): Promise<ProviderRateLimitView> {
  const environment = normalizeEnvironment(environmentInput);
  const existing = await loadSettings(provider.id, environment);
  const settings = validateSettings(input, existing.settings);

  const key = settingsKey(provider.id, environment);
  const value = JSON.stringify(settings);
  await prisma.platformSettings.upsert({
    where: { key },
    create: {
      key,
      value,
      note: `Courier provider rate limiter (${provider.slug} ${environment}) — admin set`,
    },
    update: { value },
  });

  cache.set(key, { settings, fromStore: true, loadedAt: Date.now() });
  applyToLimiter(provider.id, environment, settings);
  return rateLimitView(provider, environment);
}

/** Every provider with its live limiter state for one environment. */
export async function listRateLimitViews(environmentInput: unknown): Promise<ProviderRateLimitView[]> {
  const environment = normalizeEnvironment(environmentInput);
  const providers = await prisma.courierProviders.findMany({ orderBy: { priority: "asc" } });
  return Promise.all(
    providers.map((provider) =>
      rateLimitView(
        {
          id: provider.id,
          slug: provider.slug,
          displayName: provider.displayName,
          name: provider.name,
          logo: provider.logo,
        },
        environment,
      ),
    ),
  );
}

/** Resolves a provider by id or slug, then persists new limits for it. */
export async function updateProviderRateLimitSettings(
  identifier: string,
  environmentInput: unknown,
  input: unknown,
): Promise<ProviderRateLimitView> {
  if (!identifier) throw new RateLimitProviderNotFoundError("");
  const provider = await prisma.courierProviders.findFirst({
    where: { OR: [{ id: identifier }, { slug: identifier.toLowerCase() }] },
    select: { id: true, slug: true, name: true, displayName: true, logo: true },
  });
  if (!provider) throw new RateLimitProviderNotFoundError(identifier);
  return updateRateLimitSettings(provider, environmentInput, input);
}

/** Test helper: forget cached settings and queued/counted state. */
export function resetRateLimitStateForTests(): void {
  cache.clear();
  providerLimiter.reset();
}
