// src/modules/courier/sync/sync-runner.ts
//
// Provider-independent sync engine.
//
// Guarantees (each one has a test in tests/courier-sync-*.test.ts):
//   1. Every committed batch has a durable checkpoint written with it.
//   2. A failed batch never advances run.currentCheckpoint — resume re-reads
//      the same page.
//   3. Resume continues from the last committed checkpoint and never replays a
//      committed batch.
//   4. Upsert is keyed by (courierProviderId, externalId, environment), so
//      re-running a completed sync creates no duplicates and the sandbox and
//      production catalogues never overwrite each other.
//   5. Concurrent runs are prevented by the service (friendly 409) and by a
//      partial unique index in the database (backstop).
//   6. Failures are recorded per batch with the offending external ids.
//   7. Everything lives in tables, so history survives restarts.
//
// The runner never branches on a provider name and never touches credentials.

import { createHash } from "node:crypto";
import type {
  CourierProviderAdapter,
  NormalizedProviderLocation,
  SyncCheckpoint,
} from "../providers/adapter.types.ts";
import {
  CapabilityNotSupportedError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "../providers/adapter.types.ts";
import type { SyncBatchError, SyncCounters, SyncDb, SyncLogger } from "./sync.types.ts";
import { detectRateLimit } from "../rate-limit/rate-limit.limiter.ts";

export interface SyncRunRow {
  id: string;
  courierProviderId: string;
  environment: string;
  currentCheckpoint?: unknown;
  totalFetched?: number;
  totalCreated?: number;
  totalUpdated?: number;
  totalUnchanged?: number;
  totalFailed?: number;
  totalDeactivated?: number;
}

export interface RunSyncOptions {
  db: SyncDb;
  adapter: CourierProviderAdapter;
  run: SyncRunRow;
  signal?: AbortSignal;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  logger?: SyncLogger;
  maxAttemptsPerPage?: number;
  retryBaseDelayMs?: number;
  maxPages?: number;
  pageTimeoutMs?: number;
  detectDeactivations?: boolean;
  /** Called as soon as a provider 429 is observed (before the wait), so the
   *  run row can tell the admin when it will resume. */
  onRateLimit?: (info: { resumeAt: Date; retryAfterMs: number }) => Promise<void> | void;
}

export interface SyncRunResult {
  status: "COMPLETED" | "FAILED" | "CANCELLED";
  counters: SyncCounters;
  batches: number;
  lastError?: string;
}

class SyncCancelled extends Error {
  constructor() {
    super("Sync cancelled");
    this.name = "SyncCancelled";
  }
}

const silentLogger: SyncLogger = { info: () => {}, warn: () => {}, error: () => {} };

const safeMessage = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 500);
};

/** Stable hash of the normalized fields the hub actually stores. `raw` is
 *  excluded so a provider adding an unrelated field does not look like a
 *  change. */
export function contentHashOf(item: NormalizedProviderLocation): string {
  const canonical = JSON.stringify([
    item.externalId,
    item.externalParentId ?? null,
    item.level,
    item.name,
    item.nameLocal ?? null,
    item.cityExternalId ?? null,
    item.zoneExternalId ?? null,
    item.areaExternalId ?? null,
    item.cityName ?? null,
    item.zoneName ?? null,
    item.areaName ?? null,
    item.providerCode ?? null,
    item.homeDeliveryAvailable ?? true,
    item.pickupAvailable ?? false,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ProviderTemporaryError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderRateLimitError) return true;
  if (err instanceof ProviderTemporaryError) return true;
  if (err instanceof CapabilityNotSupportedError) return false;
  if (err instanceof SyncCancelled) return false;
  if (err instanceof Error && err.name === "AbortError") return false;
  return false;
}

/** Retry-After when the adapter typed the error; header/1 s otherwise. */
function rateLimitDelayMs(err: unknown): number {
  if (err instanceof ProviderRateLimitError) return Math.max(0, err.retryAfterMs);
  return detectRateLimit(err).retryAfterMs ?? 1_000;
}

export async function runSync(opts: RunSyncOptions): Promise<SyncRunResult> {
  const { db, adapter, run } = opts;
  const now = opts.now ?? (() => new Date());
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const logger = opts.logger ?? silentLogger;
  const maxAttempts = Math.max(1, opts.maxAttemptsPerPage ?? 3);
  const retryBaseDelayMs = Math.max(1, opts.retryBaseDelayMs ?? 500);
  const maxPages = Math.max(1, opts.maxPages ?? 1000);
  const pageTimeoutMs = opts.pageTimeoutMs ?? 30_000;
  const detectDeactivations = opts.detectDeactivations !== false;
  const signal = opts.signal;

  const counters: SyncCounters = {
    fetched: run.totalFetched ?? 0,
    created: run.totalCreated ?? 0,
    updated: run.totalUpdated ?? 0,
    unchanged: run.totalUnchanged ?? 0,
    failed: run.totalFailed ?? 0,
    deactivated: run.totalDeactivated ?? 0,
  };

  let checkpoint = (run.currentCheckpoint as SyncCheckpoint | null) ?? null;

  const lastBatch = await db.courierSyncBatch.findFirst({
    where: { syncRunId: run.id },
    orderBy: { batchNumber: "desc" },
  });
  let batchNumber = Number(lastBatch?.batchNumber ?? 0);

  const countersData = () => ({
    totalFetched: counters.fetched,
    totalCreated: counters.created,
    totalUpdated: counters.updated,
    totalUnchanged: counters.unchanged,
    totalFailed: counters.failed,
    totalDeactivated: counters.deactivated,
  });

  const cancel = async (): Promise<SyncRunResult> => {
    await db.courierSyncRun.update({
      where: { id: run.id },
      data: { status: "CANCELLED", resumable: true, completedAt: now(), ...countersData() },
    });
    logger.warn(`[courier-sync] run ${run.id} cancelled`);
    return { status: "CANCELLED", counters, batches: batchNumber };
  };

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    if (signal?.aborted) return cancel();

    // Authoritative cancellation check — a different process may have set it.
    const fresh = await db.courierSyncRun.findUnique({ where: { id: run.id } });
    if (fresh?.status === "CANCELLED") {
      return { status: "CANCELLED", counters, batches: batchNumber };
    }

    batchNumber += 1;
    const batch = await db.courierSyncBatch.create({
      data: {
        syncRunId: run.id,
        batchNumber,
        ...(checkpoint ? { checkpointBefore: checkpoint } : {}),
        status: "RUNNING",
        startedAt: now(),
      },
    });

    const errors: SyncBatchError[] = [];
    let fetchedCount = 0;
    let processedCount = 0;

    try {
      const page = await fetchPageWithRetry({
        adapter,
        run,
        checkpoint,
        signal,
        pageTimeoutMs,
        maxAttempts,
        retryBaseDelayMs,
        sleep,
        logger,
        now,
        onRateLimit: opts.onRateLimit,
      });

      if (signal?.aborted) throw new SyncCancelled();

      fetchedCount = page.items.length;
      counters.fetched += fetchedCount;

      for (const item of page.items) {
        try {
          const outcome = await upsertProviderLocation(db, run, item, now());
          counters[outcome] += 1;
        } catch (err) {
          counters.failed += 1;
          errors.push({ externalId: item.externalId, message: safeMessage(err) });
        }
        processedCount += 1;
      }

      const sameCheckpoint =
        !!page.nextCheckpoint &&
        !!checkpoint &&
        JSON.stringify(page.nextCheckpoint) === JSON.stringify(checkpoint);
      if (sameCheckpoint) {
        throw new Error("Provider returned an unchanged checkpoint — aborting to avoid a loop");
      }

      // Commit: batch row and run checkpoint move together, after the data.
      await db.courierSyncBatch.update({
        where: { id: batch.id },
        data: {
          status: "COMPLETED",
          ...(page.nextCheckpoint ? { checkpointAfter: page.nextCheckpoint } : {}),
          fetchedCount,
          processedCount,
          errorCount: errors.length,
          ...(errors.length ? { errors } : {}),
          completedAt: now(),
        },
      });

      checkpoint = page.nextCheckpoint;
      await db.courierSyncRun.update({
        where: { id: run.id },
        data: {
          ...(checkpoint ? { currentCheckpoint: checkpoint } : {}),
          // A committed page means the previous rate-limit notice is stale.
          lastError: null,
          ...countersData(),
        },
      });

      if (!page.nextCheckpoint) {
        return finishRun({ db, run, counters, batchNumber, now, logger, detectDeactivations, countersData });
      }
    } catch (err) {
      const isCancel = err instanceof SyncCancelled || (signal?.aborted ?? false);
      const message = isCancel ? "Sync cancelled" : safeMessage(err);

      await db.courierSyncBatch.update({
        where: { id: batch.id },
        data: {
          status: "FAILED",
          fetchedCount,
          processedCount,
          errorCount: errors.length + 1,
          errors: [...errors, { externalId: "", message }],
          completedAt: now(),
        },
      });

      if (isCancel) {
        return cancel();
      }

      await db.courierSyncRun.update({
        where: { id: run.id },
        data: {
          status: "FAILED",
          lastError: message,
          resumable: true,
          completedAt: now(),
          ...countersData(),
        },
      });
      logger.error(`[courier-sync] run ${run.id} failed: ${message}`);
      return { status: "FAILED", counters, batches: batchNumber, lastError: message };
    }
  }

  const message = `Sync exceeded the maximum of ${maxPages} pages without completing`;
  await db.courierSyncRun.update({
    where: { id: run.id },
    data: {
      status: "FAILED",
      lastError: message,
      resumable: true,
      completedAt: now(),
      ...countersData(),
    },
  });
  return { status: "FAILED", counters, batches: batchNumber, lastError: message };
}

async function fetchPageWithRetry(args: {
  adapter: CourierProviderAdapter;
  run: SyncRunRow;
  checkpoint: SyncCheckpoint | null;
  signal?: AbortSignal;
  pageTimeoutMs: number;
  maxAttempts: number;
  retryBaseDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  logger: SyncLogger;
  now: () => Date;
  onRateLimit?: (info: { resumeAt: Date; retryAfterMs: number }) => Promise<void> | void;
}) {
  const {
    adapter,
    run,
    checkpoint,
    signal,
    pageTimeoutMs,
    maxAttempts,
    retryBaseDelayMs,
    sleep,
    now,
    onRateLimit,
  } = args;
  let attempt = 0;

  for (;;) {
    attempt += 1;
    if (signal?.aborted) throw new SyncCancelled();
    try {
      return await withTimeout(
        adapter.fetchLocationPage({
          courierProviderId: run.courierProviderId,
          environment: run.environment === "PRODUCTION" ? "PRODUCTION" : "SANDBOX",
          checkpoint,
          signal,
        }),
        pageTimeoutMs,
        `${adapter.slug} location page`,
      );
    } catch (err) {
      if (!isRetryable(err) || attempt >= maxAttempts) throw err;
      const isRateLimit =
        err instanceof ProviderRateLimitError || detectRateLimit(err).limited;
      const delay = isRateLimit
        ? Math.max(0, rateLimitDelayMs(err))
        : retryBaseDelayMs * 2 ** (attempt - 1);
      if (isRateLimit) {
        // Surface the wait on the run row while it is still RUNNING. A write
        // failure must never break the retry itself.
        try {
          await onRateLimit?.({
            resumeAt: new Date(now().getTime() + delay),
            retryAfterMs: delay,
          });
        } catch (writeErr) {
          args.logger.warn(
            `[courier-sync] could not record rate-limit notice for run ${run.id}: ${safeMessage(writeErr)}`,
          );
        }
      }
      args.logger.warn(
        `[courier-sync] ${adapter.slug} page attempt ${attempt}/${maxAttempts} failed, retrying in ${delay}ms: ${safeMessage(err)}`,
      );
      await sleep(delay);
    }
  }
}

/** The run's environment, narrowed to the two catalogue namespaces the DB
 *  models. Anything unexpected is treated as SANDBOX (the safer catalogue). */
function runEnvironment(run: SyncRunRow): "SANDBOX" | "PRODUCTION" {
  return run.environment === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
}

async function upsertProviderLocation(
  db: SyncDb,
  run: SyncRunRow,
  item: NormalizedProviderLocation,
  at: Date,
): Promise<"created" | "updated" | "unchanged"> {
  const environment = runEnvironment(run);
  const hash = contentHashOf(item);
  const existing = await db.courierProviderLocation.findUnique({
    where: {
      courierProviderId_externalId_environment: {
        courierProviderId: run.courierProviderId,
        externalId: item.externalId,
        environment,
      },
    },
  });

  const base = {
    externalParentId: item.externalParentId ?? null,
    level: item.level,
    name: item.name,
    nameLocal: item.nameLocal ?? null,
    cityExternalId: item.cityExternalId ?? null,
    zoneExternalId: item.zoneExternalId ?? null,
    areaExternalId: item.areaExternalId ?? null,
    cityName: item.cityName ?? null,
    zoneName: item.zoneName ?? null,
    areaName: item.areaName ?? null,
    providerCode: item.providerCode ?? null,
    homeDeliveryAvailable: item.homeDeliveryAvailable ?? true,
    pickupAvailable: item.pickupAvailable ?? false,
    rawData: item.raw ?? undefined,
    contentHash: hash,
    lastSeenAt: at,
    lastSyncRunId: run.id,
    isPresent: true,
    deactivatedAt: null,
  };

  if (!existing) {
    await db.courierProviderLocation.create({
      data: {
        courierProviderId: run.courierProviderId,
        environment,
        externalId: item.externalId,
        firstSeenAt: at,
        ...base,
      },
    });
    return "created";
  }

  if (existing.contentHash !== hash || existing.isPresent === false) {
    await db.courierProviderLocation.update({ where: { id: existing.id }, data: base });
    return "updated";
  }

  await db.courierProviderLocation.update({
    where: { id: existing.id },
    data: { lastSeenAt: at, lastSyncRunId: run.id },
  });
  return "unchanged";
}

async function finishRun(args: {
  db: SyncDb;
  run: SyncRunRow;
  counters: SyncCounters;
  batchNumber: number;
  now: () => Date;
  logger: SyncLogger;
  detectDeactivations: boolean;
  countersData: () => Record<string, number>;
}): Promise<SyncRunResult> {
  const { db, run, counters, batchNumber, now, logger, detectDeactivations } = args;

  if (detectDeactivations) {
    const res = await db.courierProviderLocation.updateMany({
      where: {
        courierProviderId: run.courierProviderId,
        environment: runEnvironment(run),
        isPresent: true,
        OR: [{ lastSyncRunId: null }, { lastSyncRunId: { not: run.id } }],
      },
      data: { isPresent: false, deactivatedAt: now() },
    });
    counters.deactivated += res?.count ?? 0;
  }

  await db.courierSyncRun.update({
    where: { id: run.id },
    data: {
      status: "COMPLETED",
      completedAt: now(),
      resumable: false,
      lastError: null,
      ...args.countersData(),
    },
  });

  logger.info(
    `[courier-sync] run ${run.id} completed: ${counters.fetched} fetched, ${counters.created} created, ${counters.updated} updated, ${counters.unchanged} unchanged, ${counters.failed} failed, ${counters.deactivated} deactivated`,
  );
  return { status: "COMPLETED", counters, batches: batchNumber };
}
