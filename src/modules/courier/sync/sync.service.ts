// src/modules/courier/sync/sync.service.ts
//
// Orchestration around the engine: provider resolution, capability checks,
// the concurrency guard, background execution and read models for the admin
// UI. All provider-specific behaviour stays in the adapter.

import { prisma } from "../../../config/prisma.ts";
import type { CourierProviderAdapter, ProviderEnvironment } from "../providers/adapter.types.ts";
import {
  CapabilityNotSupportedError,
} from "../providers/adapter.types.ts";
import { defaultAdapterRegistry, type AdapterRegistry } from "../providers/registry.ts";
import { runSync } from "./sync-runner.ts";
import { recordSyncRunCheck } from "../connection/connection.service.ts";
import {
  SyncConflictError,
  SyncEndpointGuardError,
  SyncOptionsInvalidError,
  SyncRunNotFoundError,
  SyncRunNotResumableError,
  UnknownProviderAdapterError,
  type CourierSyncType,
  type SyncDb,
  type SyncLogger,
} from "./sync.types.ts";
import {
  EnvironmentMismatchError,
  requireEnvironment,
} from "../environment.ts";
import { SANDBOX_HOST_ALLOWLIST, endpointHost } from "../sandbox-allowlist.ts";
import { withProviderPriority } from "../rate-limit/rate-limit.service.ts";

/** The single wording the run row, the API and the UI share. */
export const RATE_LIMIT_NOTICE_PREFIX = "Rate limited, resumes at ";
export function rateLimitNotice(resumeAt: Date): string {
  return `${RATE_LIMIT_NOTICE_PREFIX}${resumeAt.toISOString()}`;
}

export interface SyncServiceDeps {
  db: SyncDb;
  registry: AdapterRegistry;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  logger: SyncLogger;
  /** false in tests: the run is awaited so assertions can run immediately. */
  runInBackground: boolean;
  maxAttemptsPerPage?: number;
  retryBaseDelayMs?: number;
  pageTimeoutMs?: number;
  maxPages?: number;
}

export interface StartSyncInput {
  /** Provider row id or slug. */
  provider: string;
  syncType?: CourierSyncType;
  initiatedBy?: string | null;
  /** Chosen in the admin UI; the service never defaults it. */
  environment: ProviderEnvironment;
  /** Optional provider city ids (Pathao). Omit for the full catalogue. */
  cityIds?: number[];
}

/** Absent = full catalogue. Anything malformed is a client error, never a
 *  silently ignored filter. */
function normalizeCityIds(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new SyncOptionsInvalidError("cityIds must be an array of provider city ids");
  }
  if (value.length === 0) {
    throw new SyncOptionsInvalidError(
      "cityIds was empty — omit it to sync the full catalogue",
    );
  }
  const ids: number[] = [];
  for (const raw of value) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
      throw new SyncOptionsInvalidError(
        "cityIds must contain only positive integer provider city ids",
      );
    }
    if (!ids.includes(raw)) ids.push(raw);
  }
  return ids;
}

const consoleLogger: SyncLogger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg, err) => console.error(msg, err ?? ""),
};

export function createSyncService(overrides: Partial<SyncServiceDeps> = {}) {
  const deps: SyncServiceDeps = {
    db: (overrides.db ?? (prisma as unknown as SyncDb)) as SyncDb,
    registry: overrides.registry ?? defaultAdapterRegistry,
    now: overrides.now ?? (() => new Date()),
    sleep:
      overrides.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    logger: overrides.logger ?? consoleLogger,
    runInBackground: overrides.runInBackground ?? true,
    maxAttemptsPerPage: overrides.maxAttemptsPerPage,
    retryBaseDelayMs: overrides.retryBaseDelayMs,
    pageTimeoutMs: overrides.pageTimeoutMs,
    maxPages: overrides.maxPages,
  };

  async function resolveProvider(identifier: string) {
    if (!identifier) throw new UnknownProviderAdapterError("");
    const row = await deps.db.courierProviders.findFirst({
      where: { OR: [{ id: identifier }, { slug: identifier.toLowerCase() }] },
    });
    if (!row) throw new UnknownProviderAdapterError(identifier);
    return row;
  }

  function resolveAdapter(provider: { slug: string }): CourierProviderAdapter {
    const adapter = deps.registry.get(provider.slug);
    if (!adapter) throw new UnknownProviderAdapterError(provider.slug);
    return adapter;
  }

  function assertCapability(adapter: CourierProviderAdapter, syncType: CourierSyncType) {
    if (syncType === "LOCATIONS" && !adapter.capabilities.supportsLocationSync) {
      throw new CapabilityNotSupportedError(adapter.slug, "supportsLocationSync");
    }
    if (syncType === "STORES" && !adapter.capabilities.supportsStoreSync) {
      throw new CapabilityNotSupportedError(adapter.slug, "supportsStoreSync");
    }
  }

  /** A RUNNING run with no batch activity for this long is treated as dead:
   *  the process that owned it is gone, so it is failed closed and a new
   *  sync/resume may proceed. Batch commits are ~1-2s apart and rate-limit
   *  waits are minutes, so 2 hours of silence can only mean an orphaned run. */
  const STALE_RUN_MS = 2 * 60 * 60 * 1000;

  /** Batches left RUNNING by a dead process are reconciled to FAILED so the
   *  drawer never shows phantom in-flight work. */
  async function reconcileOrphanedBatches(syncRunId: string, reason: string) {
    const orphanDelegate = (deps.db as any).courierSyncBatch;
    if (!orphanDelegate?.updateMany) return 0;
    const res = await orphanDelegate.updateMany({
      where: { syncRunId, status: "RUNNING" },
      data: {
        status: "FAILED",
        completedAt: deps.now(),
        errors: [{ message: reason }],
      },
    });
    return res?.count ?? 0;
  }

  async function lastBatchActivityAt(runId: string): Promise<Date | null> {
    const last = await deps.db.courierSyncBatch.findFirst({
      where: { syncRunId: runId },
      orderBy: { batchNumber: "desc" },
    });
    const started = last?.startedAt ? new Date(last.startedAt) : null;
    const completed = last?.completedAt ? new Date(last.completedAt) : null;
    const candidates = [started, completed].filter(Boolean) as Date[];
    if (!candidates.length) return null;
    return new Date(Math.max(...candidates.map((d) => d.getTime())));
  }

  async function assertNoRunningRun(
    courierProviderId: string,
    environment: ProviderEnvironment,
  ) {
    // One active run per provider AND environment, across sync types: two
    // syncs against the same provider account would fight for the same quota
    // and interleave their deactivation passes.
    const running = await deps.db.courierSyncRun.findFirst({
      where: { courierProviderId, environment, status: "RUNNING" },
    });
    if (!running) return;

    // Stale-run recovery: a RUNNING row whose newest batch has been silent
    // for STALE_RUN_MS belongs to a dead process. Fail it closed (resumable)
    // instead of blocking every future sync for this provider+environment.
    const activityAt = await lastBatchActivityAt(running.id);
    const reference = activityAt ?? new Date(running.startedAt ?? deps.now());
    const silentMs = deps.now().getTime() - reference.getTime();
    if (silentMs > STALE_RUN_MS) {
      const reconciled = await reconcileOrphanedBatches(
        running.id,
        "Run marked FAILED: no batch activity for over 2 hours — the owning process is gone.",
      );
      await deps.db.courierSyncRun.update({
        where: { id: running.id },
        data: {
          status: "FAILED",
          resumable: true,
          completedAt: deps.now(),
          lastError: `Auto-failed stale run: no batch activity for ${Math.round(silentMs / 60000)} minutes${reconciled ? ` (${reconciled} orphaned batch(es) reconciled)` : ""}. Resume to continue from the last committed checkpoint.`,
        },
      });
      deps.logger.warn(
        `[courier-sync] stale RUNNING run ${running.id} auto-failed after ${Math.round(silentMs / 60000)}min of silence`,
      );
      return;
    }

    throw new SyncConflictError(
      running.id,
      `A sync for this provider is already running in ${environment}. Wait for it to finish (or cancel it) before starting another.`,
    );
  }

  /** The DB backstop is still keyed on (provider, syncType), so a run in the
   *  OTHER environment of the same type can make the insert fail. Report that
   *  precisely instead of a generic conflict. */
  async function conflictFromUniqueViolation(
    courierProviderId: string,
    syncType: CourierSyncType,
    environment: ProviderEnvironment,
  ): Promise<SyncConflictError> {
    const running = await deps.db.courierSyncRun.findFirst({
      where: { courierProviderId, syncType, status: "RUNNING" },
    });
    const otherEnvironment =
      running && String(running.environment ?? "").toUpperCase() !== environment;
    return new SyncConflictError(
      running?.id ?? "unknown",
      otherEnvironment
        ? `A ${syncType === "STORES" ? "store" : "location"} sync for this provider is already running in ${String(running!.environment).toUpperCase()}. Finish or cancel it first.`
        : `A sync for this provider is already running in ${environment}. Wait for it to finish (or cancel it) before starting another.`,
    );
  }

  function assertSandboxEndpoint(
    provider: { sandboxBaseUrl?: string | null },
    environment: ProviderEnvironment,
  ) {
    // Production is allowed by design (the admin confirmed it in the UI). The
    // sandbox allowlist stays unconditional so a SANDBOX run can never be
    // pointed at a production host, whatever the client sends.
    if (environment === "PRODUCTION") return;
    const host = endpointHost(provider.sandboxBaseUrl);
    if (!SANDBOX_HOST_ALLOWLIST.has(host)) {
      throw new SyncEndpointGuardError(
        `Sandbox courier sync refused: base URL host "${host || "<missing or invalid>"}" is not an allowlisted sandbox host`,
      );
    }
  }

  /** The run row's own environment is authoritative; anything unexpected is
   *  treated as SANDBOX (the safer catalogue). */
  function runEnvironmentOf(run: { environment?: unknown }): ProviderEnvironment {
    return String(run.environment ?? "").toUpperCase() === "PRODUCTION"
      ? "PRODUCTION"
      : "SANDBOX";
  }

  /** Resume/cancel must name the run's environment so a stale UI tab cannot
   *  act on the other environment's run. */
  function assertRequestedEnvironment(
    run: { environment?: unknown },
    requested?: unknown,
  ) {
    if (requested === undefined || requested === null || requested === "") return;
    const expected = runEnvironmentOf(run);
    const received = requireEnvironment(requested);
    if (received !== expected) throw new EnvironmentMismatchError(expected, received);
  }

  async function execute(run: any, adapter: CourierProviderAdapter) {
    const task = async () => {
      try {
        // Every provider call made by the adapter inherits SYNC priority: it
        // queues behind bookings, pickups, quotes and connection tests.
        await withProviderPriority("SYNC", () =>
          runSync({
            db: deps.db,
            adapter,
            run,
            now: deps.now,
            sleep: deps.sleep,
            logger: deps.logger,
            maxAttemptsPerPage: deps.maxAttemptsPerPage,
            retryBaseDelayMs: deps.retryBaseDelayMs,
            pageTimeoutMs: deps.pageTimeoutMs ?? adapter.pageTimeoutMs,
            maxPages: deps.maxPages,
            onRateLimit: async ({ resumeAt }) => {
              // Status stays RUNNING: this is a wait, not a failure. The UI
              // reads lastError as the "Rate limited, resumes at ..." notice
              // and the limiter endpoint supplies the live cooldown.
              await deps.db.courierSyncRun.update({
                where: { id: run.id },
                data: { lastError: rateLimitNotice(resumeAt) },
              });
            },
          }),
        );
      } catch (err) {
        // runSync records its own failures; this only catches an unexpected
        // throw (e.g. the run row disappeared).
        deps.logger.error(`[courier-sync] run ${run.id} crashed outside the engine`, err);
      } finally {
        await recordRunCheck(run.id, adapter);
      }
    };
    if (deps.runInBackground) void task();
    else await task();
  }

  /** One connection-history row per run (never per provider request). A
   *  missing table or write error is logged and swallowed. */
  async function recordRunCheck(runId: string, adapter: CourierProviderAdapter) {
    if (!deps.db.courierConnectionCheck) return;
    try {
      const finalRun = await deps.db.courierSyncRun.findUnique({ where: { id: runId } });
      if (!finalRun) return;
      await recordSyncRunCheck({
        db: deps.db,
        run: finalRun,
        providerLabel: adapter.displayName,
        now: deps.now,
        logger: deps.logger,
      });
    } catch (err) {
      deps.logger.warn(
        `[courier-sync] connection history skipped for run ${runId}: ${
          (err as Error)?.message ?? err
        }`,
      );
    }
  }

  return {
    capabilities() {
      return deps.registry.capabilityMatrix();
    },

    async startSync(input: StartSyncInput) {
      const environment = requireEnvironment(input.environment);
      const cityIds = normalizeCityIds(input.cityIds);
      const provider = await resolveProvider(input.provider);
      if (provider.isActive === false) {
        throw new Error(`Courier provider ${provider.slug} is inactive`);
      }
      assertSandboxEndpoint(provider, environment);
      const adapter = resolveAdapter(provider);
      if (cityIds && !adapter.listSyncCities) {
        throw new SyncOptionsInvalidError(
          `City filtering is not supported by provider ${provider.slug}`,
        );
      }
      const syncType: CourierSyncType = input.syncType ?? "LOCATIONS";
      assertCapability(adapter, syncType);
      await assertNoRunningRun(provider.id, environment);

      let run: any;
      try {
        run = await deps.db.courierSyncRun.create({
          data: {
            courierProviderId: provider.id,
            syncType,
            status: "RUNNING",
            initiatedBy: input.initiatedBy ?? null,
            environment,
            startedAt: deps.now(),
            resumable: true,
            // No schema change: the filter lives in the run's existing
            // checkpoint JSON. runSync seeds its first page from this and a
            // resume reads it straight back.
            ...(cityIds ? { currentCheckpoint: { syncOptions: { cityIds } } } : {}),
          },
        });
      } catch (err: any) {
        // Database backstop: partial unique index on (provider, type, RUNNING).
        if (String(err?.code) === "P2002") {
          throw await conflictFromUniqueViolation(provider.id, syncType, environment);
        }
        throw err;
      }

      await execute(run, adapter);
      return deps.runInBackground
        ? run
        : (await deps.db.courierSyncRun.findUnique({ where: { id: run.id } })) ?? run;
    },

    /** Resume == retry failed batches: both continue from the last committed checkpoint. */
    async resumeRun(runId: string, requestedEnvironment?: ProviderEnvironment) {
      const run = await deps.db.courierSyncRun.findUnique({ where: { id: runId } });
      if (!run) throw new SyncRunNotFoundError(runId);
      if (!["FAILED", "CANCELLED", "PARTIAL"].includes(run.status)) {
        throw new SyncRunNotResumableError(runId, run.status);
      }
      assertRequestedEnvironment(run, requestedEnvironment);

      const provider = await deps.db.courierProviders.findUnique({ where: { id: run.courierProviderId } });
      if (!provider) throw new UnknownProviderAdapterError(run.courierProviderId);
      assertSandboxEndpoint(provider, runEnvironmentOf(run));
      const adapter = resolveAdapter(provider);
      assertCapability(adapter, run.syncType);

      await assertNoRunningRun(run.courierProviderId, runEnvironmentOf(run));

      // Reconcile batches orphaned mid-flight (process restart, cancel race):
      // they stay RUNNING forever otherwise and confuse the run drawer.
      await reconcileOrphanedBatches(
        run.id,
        "Batch interrupted — the sync resumes from the last committed checkpoint.",
      );

      await deps.db.courierSyncRun.update({
        where: { id: run.id },
        data: { status: "RUNNING", completedAt: null, lastError: null },
      });
      const fresh = await deps.db.courierSyncRun.findUnique({ where: { id: run.id } });
      await execute(fresh, adapter);
      return deps.runInBackground
        ? fresh
        : (await deps.db.courierSyncRun.findUnique({ where: { id: run.id } })) ?? fresh;
    },

    async cancelRun(runId: string, requestedEnvironment?: ProviderEnvironment) {
      const existing = await deps.db.courierSyncRun.findUnique({ where: { id: runId } });
      if (!existing) throw new SyncRunNotFoundError(runId);
      assertRequestedEnvironment(existing, requestedEnvironment);
      const res = await deps.db.courierSyncRun.updateMany({
        where: { id: runId, status: "RUNNING" },
        data: { status: "CANCELLED", resumable: true, completedAt: deps.now() },
      });
      if (res.count === 0) throw new SyncRunNotResumableError(runId, existing.status);
      return deps.db.courierSyncRun.findUnique({ where: { id: runId } });
    },

    async getRun(runId: string) {
      const run = await deps.db.courierSyncRun.findUnique({ where: { id: runId } });
      if (!run) throw new SyncRunNotFoundError(runId);
      const batches = await deps.db.courierSyncBatch.findMany({
        where: { syncRunId: runId },
        orderBy: { batchNumber: "asc" },
      });
      return { ...run, batches };
    },

    async listRuns(filters: { providerId?: string; status?: string; take?: number } = {}) {
      const take = Math.min(Math.max(filters.take ?? 20, 1), 100);
      return deps.db.courierSyncRun.findMany({
        where: {
          ...(filters.providerId ? { courierProviderId: filters.providerId } : {}),
          ...(filters.status ? { status: filters.status as any } : {}),
        },
        orderBy: { startedAt: "desc" },
        take,
      });
    },

    async listProviders(requestedEnvironment: ProviderEnvironment) {
      const environment = requireEnvironment(requestedEnvironment);
      const providers = await deps.db.courierProviders.findMany({ orderBy: { priority: "asc" } });
      const countsFor = async (providerId: string, env: ProviderEnvironment) => {
        const where = { courierProviderId: providerId, environment: env };
        const total = await deps.db.courierProviderLocation.count({ where });
        const present = await deps.db.courierProviderLocation.count({
          where: { ...where, isPresent: true },
        });
        // Per-level breakdown for the provider overview cards. Levels are a
        // small closed set; one count per level keeps this cheap.
        const LEVELS = ["CITY", "ZONE", "AREA", "THANA"];
        const levels: Record<string, number> = {};
        await Promise.all(
          LEVELS.map(async (lvl) => {
            levels[lvl] = await deps.db.courierProviderLocation.count({
              where: { ...where, isPresent: true, level: lvl },
            });
          }),
        );
        return { total, present, absent: total - present, levels };
      };
      const out = [];
      for (const provider of providers) {
        const adapter = deps.registry.get(provider.slug);
        const [lastRun, lastCompleted] = await Promise.all([
          deps.db.courierSyncRun.findFirst({
            where: { courierProviderId: provider.id },
            orderBy: { startedAt: "desc" },
          }),
          deps.db.courierSyncRun.findFirst({
            where: { courierProviderId: provider.id, status: "COMPLETED" },
            orderBy: { completedAt: "desc" },
          }),
        ]);
        const sandbox = await countsFor(provider.id, "SANDBOX");
        const production = await countsFor(provider.id, "PRODUCTION");
        const inventory = environment === "PRODUCTION" ? production : sandbox;
        out.push({
          id: provider.id,
          slug: provider.slug,
          name: provider.name,
          displayName: provider.displayName ?? adapter?.displayName ?? provider.name,
          logo: provider.logo ?? null,
          isActive: provider.isActive,
          hasAdapter: !!adapter,
          capabilities: adapter?.capabilities ?? null,
          lastRun: lastRun ?? null,
          lastCompletedRun: lastCompleted ?? null,
          inventory: {
            ...inventory,
            byEnvironment: { SANDBOX: sandbox, PRODUCTION: production },
          },
        });
      }
      return out;
    },

    async listProviderLocations(filters: {
      providerId: string;
      environment: ProviderEnvironment;
      isPresent?: boolean;
      level?: string;
      q?: string;
      mapped?: "yes" | "no";
      take?: number;
      skip?: number;
    }) {
      const take = Math.min(Math.max(filters.take ?? 50, 1), 200);
      const where: Record<string, any> = {
        courierProviderId: filters.providerId,
        environment: requireEnvironment(filters.environment),
      };
      if (filters.isPresent !== undefined) where.isPresent = filters.isPresent;
      if (filters.level) where.level = filters.level;
      if (filters.q) {
        where.OR = [
          { name: { contains: filters.q, mode: "insensitive" } },
          { nameLocal: { contains: filters.q, mode: "insensitive" } },
          { areaName: { contains: filters.q, mode: "insensitive" } },
          { cityName: { contains: filters.q, mode: "insensitive" } },
          { externalId: { equals: filters.q } },
        ];
      }

      // Mapping status: a catalogue unit counts as mapped when a saved
      // CourierServicableAreas row references its booking id — AREA/THANA rows
      // by externalId, ZONE rows by zoneExternalId (Pathao zone:{id} externalId
      // is not the booking id). Inactive mapping rows still count: the unique
      // key means the unit cannot be mapped twice anyway.
      if (filters.mapped === "yes" || filters.mapped === "no") {
        const maps = await (deps.db as any).courierServicableAreas?.findMany({
          where: { courierProviderId: filters.providerId, environment: where.environment },
          select: { courierAreaId: true, courierZoneId: true },
        });
        const areaIds = [...new Set((maps ?? []).map((m: any) => String(m.courierAreaId)).filter(Boolean))];
        const zoneIds = [...new Set((maps ?? []).map((m: any) => String(m.courierZoneId)).filter(Boolean))];
        const mappedOr = [
          { level: { not: "ZONE" }, externalId: { in: areaIds } },
          { level: "ZONE", zoneExternalId: { in: zoneIds } },
        ];
        if (filters.mapped === "yes") {
          where.AND = [...(where.AND ?? []), areaIds.length || zoneIds.length ? { OR: mappedOr } : { id: "__none__" }];
        } else {
          where.AND = [...(where.AND ?? []), { NOT: { OR: mappedOr } }];
        }
      }

      const [rows, total] = await Promise.all([
        deps.db.courierProviderLocation.findMany({
          where,
          orderBy: [{ cityName: "asc" }, { zoneName: "asc" }, { name: "asc" }],
          take,
          skip: Math.max(filters.skip ?? 0, 0),
        }),
        deps.db.courierProviderLocation.count({ where }),
      ]);
      return { rows, total, take, skip: Math.max(filters.skip ?? 0, 0) };
    },

    /**
     * Cities the admin can pick as a sync filter. Uses the catalogue already
     * synced for this environment; only when none is synced does it spend ONE
     * read-only provider request. Providers without a city concept report
     * `unsupported` instead of inventing a list.
     */
    async listCityOptions(input: { provider: string; environment: ProviderEnvironment }) {
      const environment = requireEnvironment(input.environment);
      const provider = await resolveProvider(input.provider);
      assertSandboxEndpoint(provider, environment);
      const adapter = resolveAdapter(provider);

      const rows = await deps.db.courierProviderLocation.findMany({
        where: {
          courierProviderId: provider.id,
          environment,
          cityExternalId: { not: null },
        },
        select: { cityExternalId: true, cityName: true },
      });
      const synced = new Map<number, { id: number; name: string }>();
      for (const row of rows) {
        const raw = row?.cityExternalId;
        if (raw === null || raw === undefined || raw === "") continue;
        const id = Number(raw);
        if (!Number.isInteger(id) || id <= 0 || synced.has(id)) continue;
        const name = String(row?.cityName ?? "").trim() || `City ${id}`;
        synced.set(id, { id, name });
      }
      if (synced.size > 0) {
        return {
          source: "SYNCED" as const,
          cities: [...synced.values()].sort((a, b) => a.name.localeCompare(b.name)),
        };
      }

      if (!adapter.listSyncCities) {
        return { source: "UNSUPPORTED" as const, cities: [] };
      }
      // Lowest priority: the admin city picker must never delay real traffic.
      const cities = await withProviderPriority("SYNC", () =>
        adapter.listSyncCities!(provider.id, environment),
      );
      return {
        source: "PROVIDER" as const,
        cities: cities
          .filter((c) => Number.isInteger(c?.id) && c.id > 0)
          .map((c) => ({ id: c.id, name: String(c.name ?? "").trim() || `City ${c.id}` }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },

    /**
     * Catalogue overview for one provider+environment: level breakdown,
     * presence, and how much of the catalogue is covered by saved mappings.
     * "Verified completeness" is NOT claimed — the provider APIs expose no
     * total-count contract, so this reports stored-state counts only.
     */
    async catalogueSummary(input: { providerId: string; environment: ProviderEnvironment }) {
      const environment = requireEnvironment(input.environment);
      const where = { courierProviderId: input.providerId, environment };
      const plDb = deps.db.courierProviderLocation;
      const areasDb = (deps.db as any).courierServicableAreas;

      const [total, present, absent, zones, areas, thanas, cities, mappings, lastCompleted] =
        await Promise.all([
          plDb.count({ where }),
          plDb.count({ where: { ...where, isPresent: true } }),
          plDb.count({ where: { ...where, isPresent: false } }),
          plDb.count({ where: { ...where, isPresent: true, level: "ZONE" } }),
          plDb.count({ where: { ...where, isPresent: true, level: "AREA" } }),
          plDb.count({ where: { ...where, isPresent: true, level: "THANA" } }),
          plDb.count({ where: { ...where, isPresent: true, level: "CITY" } }),
          areasDb
            ? areasDb.count({ where: { courierProviderId: input.providerId, environment } })
            : Promise.resolve(0),
          deps.db.courierSyncRun.findFirst({
            where: { courierProviderId: input.providerId, environment, status: "COMPLETED" },
            orderBy: { completedAt: "desc" },
          }),
        ]);

      // Mapping coverage: distinct provider units referenced by saved rows.
      let mappedUnits = 0;
      if (areasDb) {
        const maps = await areasDb.findMany({
          where: { courierProviderId: input.providerId, environment },
          select: { courierAreaId: true, courierZoneId: true },
        });
        const unitKeys = new Set<string>();
        for (const m of maps ?? []) {
          if (m.courierZoneId) unitKeys.add(`z:${m.courierZoneId}`);
          if (m.courierAreaId) unitKeys.add(`a:${m.courierAreaId}`);
        }
        mappedUnits = unitKeys.size;
      }

      return {
        providerId: input.providerId,
        environment,
        total,
        present,
        absent,
        byLevel: { CITY: cities, ZONE: zones, AREA: areas, THANA: thanas },
        mappings,
        mappedUnits,
        lastCompletedRun: lastCompleted ?? null,
        /** Honest completeness statement: we can only report what was stored. */
        completenessNote:
          "Counts reflect rows stored by completed sync runs. Provider APIs do not expose a catalogue total, so 100% completeness cannot be verified automatically — check the last run's checkpoint and failed batches.",
      };
    },

    /** Data-quality summary required by D2/D4: legacy mappings and duplicate rules. */
    async dataQuality(requestedEnvironment: ProviderEnvironment) {
      const environment = requireEnvironment(requestedEnvironment);
      const areas = (deps.db as any).courierServicableAreas;
      const rulesDb = (deps.db as any).courierPricingRules;
      const legacyMappings = areas
        ? await areas.findMany({
            where: { legacyUnverified: true, environment },
            orderBy: { lastSyncedAt: "asc" },
            take: 50,
          })
        : [];
      const rules = rulesDb ? await rulesDb.findMany({}) : [];
      const groups = new Map<string, number>();
      for (const rule of rules) {
        const key = [
          rule.courierProviderId,
          rule.deliveryType,
          rule.itemType,
          rule.fromLocationId ?? "-",
          rule.toLocationId ?? "-",
          rule.minWeight,
          rule.maxWeight ?? "-",
          rule.isActive,
        ].join("|");
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      const duplicateRuleGroups = [...groups.values()].filter((n) => n > 1).length;
      return { legacyMappings, duplicateRuleGroups, totalRules: rules.length };
    },
  };
}

export type SyncService = ReturnType<typeof createSyncService>;

export const syncService = createSyncService();
