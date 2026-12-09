// src/modules/try-on/render-worker.ts
//
// Try-on background jobs (design §3 step 6-7, §3a). Three jobs, registered
// under the dedicated TRY_ON_JOBS_ENABLED flag — completely independent of
// JOBS_ENABLED so enabling try-on never starts payout/commission/courier jobs:
//
//   try-on:render-worker      ~3s  — claims QUEUED renders, calls the provider
//                                  adapter, stores result, CONFIRM or REFUND.
//   try-on:reservation-sweeper 60s — refunds HELD/RENDERING reservations past
//                                  expiresAt and RUNNING renders past timeout.
//   try-on:photo-sweep        5min — deletes user photos + result objects past
//                                  the configured retention.
//
// Every transition is idempotent (conditional status updates + ledger
// idempotency keys), so overlapping ticks and reconcile-on-read are safe.

import sharp from "sharp";
import type { JobDefinition } from "../../jobs/job-runner.ts";
import { createTryOnCreditsService, type TryOnCreditsDb } from "./credits.service.ts";
import { tryOnPeriodKey, isMonthlyPool } from "./try-on.periods.ts";
import { presignTryOnGet, putTryOnObject, tryOnResultKey, tryOnResultThumbKey, deleteTryOnObject } from "./storage.ts";
import { resolveTryOnProvider, type ResolvedProvider } from "./providers/registry.ts";
import type { TryOnRenderRequest, ProviderJobRef, ProviderPoll } from "./providers/adapter.ts";
import type { ReservationRow, RenderRow, ReservationsDb } from "./reservations.service.ts";
import type { TryOnPhotosService } from "./photos.service.ts";
import type { TryOnSettingsService } from "./settings.service.ts";

const BATCH = 5;

export interface RenderWorkerDeps {
  db: ReservationsDb;
  settings: TryOnSettingsService;
  credits?: ReturnType<typeof createTryOnCreditsService>;
  photos: Pick<TryOnPhotosService, "sweepExpired">;
  resolveProvider?: typeof resolveTryOnProvider;
  presign?: (key: string, expiresInSec?: number) => Promise<string>;
  putObject?: (key: string, body: Buffer, contentType?: string) => Promise<void>;
  deleteObject?: (key: string) => Promise<void>;
  now?: () => Date;
  logger?: { info(m: string): void; warn(m: string): void; error(m: string, e?: unknown): void };
}

export function createTryOnJobs(deps: RenderWorkerDeps): JobDefinition[] {
  const { db, settings, photos } = deps;
  const credits = deps.credits ?? createTryOnCreditsService(db as unknown as TryOnCreditsDb);
  const resolveProvider = deps.resolveProvider ?? resolveTryOnProvider;
  const presign = deps.presign ?? ((k: string, s?: number) => presignTryOnGet(k, s));
  const putObject = deps.putObject ?? ((k: string, b: Buffer, c?: string) => putTryOnObject(k, b, c));
  const deleteObject = deps.deleteObject ?? ((k: string) => deleteTryOnObject(k));
  const now = deps.now ?? (() => new Date());
  const log = deps.logger ?? console;

  async function periodKeyFor(res: Pick<ReservationRow, "pool" | "heldAt">): Promise<string> {
    if (res.pool === "PLAN") {
      const s = await settings.getDefaults();
      if (s.planCreditRollover) return "ALL";
    }
    return tryOnPeriodKey(isMonthlyPool(res.pool), res.heldAt);
  }

  async function failReservation(reservationId: string, renderId: string | null, error: string) {
    if (renderId) {
      await db.tryOnRender.updateMany({
        where: { id: renderId, status: { in: ["QUEUED", "RUNNING"] } },
        data: { status: "FAILED", error: error.slice(0, 500) },
      });
    }
    const res = await db.tryOnReservation.findUnique({ where: { id: reservationId } });
    if (res && (res.status === "HELD" || res.status === "RENDERING")) {
      const pk = await periodKeyFor(res);
      await credits.refund(reservationId, "REFUND", db as unknown as TryOnCreditsDb, pk);
      await db.tryOnReservation.updateMany({
        where: { id: reservationId, status: { in: ["HELD", "RENDERING"] } },
        data: { failureReason: error.slice(0, 500) },
      });
    }
  }

  /**
   * Atomic success commit: reservation → CONFIRMED, render → SUCCEEDED with
   * its result keys, and the CONFIRM ledger marker all land in ONE
   * transaction. A crash mid-commit rolls everything back, so a CONFIRMED
   * reservation can never exist without result keys (the old sequence could
   * strand exactly that state). If another path already resolved the
   * reservation the claim matches 0 rows and we return false — the uploaded
   * R2 objects become harmless orphans swept by lifecycle rules.
   */
  async function commitConfirmed(
    reservation: ReservationRow,
    render: RenderRow,
    keys: { resultKey: string; resultThumbKey: string | null }
  ): Promise<boolean> {
    const apply = async (t: ReservationsDb) => {
      const claimed = await t.tryOnReservation.updateMany({
        where: { id: reservation.id, status: { in: ["HELD", "RENDERING"] } },
        data: { status: "CONFIRMED", confirmedAt: now() },
      });
      if (claimed.count !== 1) return false;
      await t.tryOnRender.update({
        where: { id: render.id },
        data: { status: "SUCCEEDED", resultKey: keys.resultKey, resultThumbKey: keys.resultThumbKey },
      });
      const pk = await periodKeyFor(reservation);
      await credits.recordConfirm(
        { id: reservation.id, pool: reservation.pool as any, vendorId: reservation.vendorId, userId: reservation.userId, credits: reservation.credits, heldAt: reservation.heldAt },
        t as unknown as TryOnCreditsDb,
        pk
      );
      return true;
    };
    if (typeof db.$transaction === "function") return db.$transaction(apply);
    return apply(db);
  }

  async function succeedReservation(reservation: ReservationRow, render: RenderRow, image: Buffer) {
    const resultKey = tryOnResultKey(reservation.id);
    const thumbKey = tryOnResultThumbKey(reservation.id);
    const thumb = await sharp(image).resize(320, 320, { fit: "inside", withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
    await putObject(resultKey, image, "image/webp");
    await putObject(thumbKey, thumb, "image/webp");
    await commitConfirmed(reservation, render, { resultKey, resultThumbKey: thumbKey });
  }

  async function processRender(render: RenderRow): Promise<void> {
    const started = Date.now();
    const reservation = await db.tryOnReservation.findUnique({ where: { id: render.reservationId } });
    if (!reservation || !(reservation.status === "HELD" || reservation.status === "RENDERING")) {
      await db.tryOnRender.updateMany({ where: { id: render.id, status: "QUEUED" }, data: { status: "FAILED", error: "reservation_not_active" } });
      return;
    }
    if (reservation.expiresAt <= now()) {
      await failReservation(reservation.id, render.id, "reservation_expired");
      return;
    }

    const s = await settings.getDefaults();
    const [photo, asset, provider] = await Promise.all([
      db.userTryOnPhoto.findUnique({ where: { id: reservation.photoId } }),
      db.productTryOnAsset.findFirst({ where: { productId: reservation.productId, status: "READY" }, orderBy: { createdAt: "desc" } }),
      resolveProvider({ providerId: reservation.providerId }, db as any),
    ]);
    if (!photo || photo.deletedAt || photo.expiresAt <= now()) {
      await failReservation(reservation.id, render.id, "photo_expired");
      return;
    }
    if (!asset?.r2Key) {
      await failReservation(reservation.id, render.id, "asset_missing");
      return;
    }
    if (!provider) {
      await failReservation(reservation.id, render.id, "provider_unavailable");
      return;
    }

    // Claim RUNNING (conditional — another worker may have taken it).
    const claimed = await db.tryOnRender.updateMany({
      where: { id: render.id, status: "QUEUED" },
      data: { status: "RUNNING", providerJobId: render.providerJobId },
    });
    if (claimed.count !== 1) return;

    const req: TryOnRenderRequest = {
      reservationId: reservation.id,
      type: reservation.tryOnType as any,
      productAsset: { r2Key: asset.r2Key, url: await presign(asset.r2Key).catch(() => ""), meta: (asset.meta as Record<string, unknown>) ?? {} },
      userPhoto: { r2Key: photo.r2Key, url: await presign(photo.r2Key).catch(() => "") },
      params: {},
    };

    const timeoutMs = provider.row.timeoutMs || s.renderTimeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    let poll: ProviderPoll;
    try {
      const out = await provider.adapter.render(req, provider.creds, signal);
      if ("jobId" in out && out.jobId) {
        // Async provider: store job id, poll on a later tick.
        await db.tryOnRender.update({ where: { id: render.id }, data: { providerJobId: out.jobId } });
        await db.tryOnReservation.updateMany({ where: { id: reservation.id }, data: { providerJobId: out.jobId } });
        return;
      }
      poll = out as ProviderPoll;
    } catch (err) {
      await db.tryOnRender.update({ where: { id: render.id }, data: { status: "FAILED", error: `provider_error: ${(err as Error).message}`.slice(0, 500), latencyMs: Date.now() - started } });
      await failReservation(reservation.id, render.id, `provider_error: ${(err as Error).message}`);
      return;
    }

    await settlePoll(reservation, render, provider, poll, started);
  }

  async function pollRunning(render: RenderRow): Promise<void> {
    if (!render.providerJobId) return;
    const reservation = await db.tryOnReservation.findUnique({ where: { id: render.reservationId } });
    if (!reservation || !(reservation.status === "HELD" || reservation.status === "RENDERING")) return;
    const provider = await resolveProvider({ providerId: reservation.providerId }, db as any);
    if (!provider) {
      await failReservation(reservation.id, render.id, "provider_unavailable");
      return;
    }
    const s = await settings.getDefaults();
    const signal = AbortSignal.timeout(provider.row.timeoutMs || s.renderTimeoutMs);
    try {
      const poll = await provider.adapter.poll({ jobId: render.providerJobId }, provider.creds, signal);
      await settlePoll(reservation, render, provider, poll, Date.now() - render.updatedAt.getTime());
    } catch (err) {
      await failReservation(reservation.id, render.id, `poll_error: ${(err as Error).message}`);
    }
  }

  async function settlePoll(reservation: ReservationRow, render: RenderRow, _provider: ResolvedProvider, poll: ProviderPoll, latencyMs: number) {
    if (poll.status === "SUCCEEDED") {
      let image: Buffer | null = null;
      if (poll.result.imageBase64) image = Buffer.from(poll.result.imageBase64, "base64");
      else if (poll.result.imageKey) {
        // Provider already stored the result in our bucket (SELF_HOSTED).
        image = null;
      } else if (poll.result.imageUrl) {
        const res = await fetch(poll.result.imageUrl, { signal: AbortSignal.timeout(30_000) });
        if (res.ok) image = Buffer.from(await res.arrayBuffer());
      }
      if (!image && poll.result.imageKey) {
        // imageKey path: mark keys directly without re-upload (SELF_HOSTED —
        // the provider already stored the result in our bucket).
        await commitConfirmed(reservation, render, {
          resultKey: poll.result.imageKey,
          resultThumbKey: tryOnResultThumbKey(reservation.id),
        });
        return;
      }
      if (!image) {
        await failReservation(reservation.id, render.id, "empty_result");
        return;
      }
      await succeedReservation(reservation, render, image);
      await db.tryOnRender.update({ where: { id: render.id }, data: { latencyMs } });
      return;
    }
    if (poll.status === "FAILED") {
      await db.tryOnRender.update({ where: { id: render.id }, data: { status: "FAILED", error: poll.error.slice(0, 500), latencyMs } });
      await failReservation(reservation.id, render.id, poll.error);
      return;
    }
    // PENDING/RUNNING — leave for next tick.
    await db.tryOnRender.update({ where: { id: render.id }, data: { latencyMs } });
  }

  async function renderWorkerTick(): Promise<void> {
    const queued = await db.tryOnRender.findMany({ where: { status: "QUEUED" }, orderBy: { createdAt: "asc" }, take: BATCH });
    for (const render of queued) {
      try {
        await processRender(render);
      } catch (err) {
        log.error(`[try-on] render ${render.id} failed`, err);
        await failReservation(render.reservationId, render.id, `worker_error: ${(err as Error).message}`);
      }
    }
    const running = await db.tryOnRender.findMany({ where: { status: "RUNNING", providerJobId: { not: null } }, take: BATCH });
    for (const render of running) {
      try {
        await pollRunning(render);
      } catch (err) {
        log.error(`[try-on] poll ${render.id} failed`, err);
      }
    }
  }

  async function sweeperTick(): Promise<void> {
    const s = await settings.getDefaults();
    const nowDate = now();
    // Expired holds → refund (idempotent via ledger keys + conditional update).
    const stale = await db.tryOnReservation.findMany({
      where: { status: { in: ["HELD", "RENDERING"] }, expiresAt: { lte: nowDate } },
      take: 50,
    });
    for (const res of stale) {
      try {
        const pk = await periodKeyFor(res);
        await credits.refund(res.id, "EXPIRE", db as unknown as TryOnCreditsDb, pk);
      } catch (err) {
        log.error(`[try-on] expire refund ${res.id} failed`, err);
      }
    }
    // Invariant: CONFIRMED reservations must always carry result keys — the
    // atomic commit guarantees this going forward; this sweep flags any
    // pre-fix or exotic stragglers so ops can reconcile them manually.
    const confirmed = await db.tryOnReservation.findMany({
      where: { status: "CONFIRMED" },
      orderBy: { confirmedAt: "asc" },
      take: 50,
    });
    for (const res of confirmed) {
      const render = await db.tryOnRender.findUnique({ where: { reservationId: res.id } });
      if (render && !render.resultKey && render.status !== "FAILED") {
        await db.tryOnRender.updateMany({
          where: { id: render.id, resultKey: null },
          data: { status: "FAILED", error: "confirmed_missing_result_key" },
        });
        log.error(`[try-on] invariant breach: reservation ${res.id} CONFIRMED without resultKey`);
      }
    }
    // RUNNING renders past provider timeout + grace → worker_lost + refund.
    const grace = s.renderTimeoutMs + 30_000;
    const lostBefore = new Date(nowDate.getTime() - grace);
    const lost = await db.tryOnRender.findMany({ where: { status: "RUNNING", updatedAt: { lte: lostBefore } }, take: 20 });
    for (const render of lost) {
      try {
        await db.tryOnRender.updateMany({ where: { id: render.id, status: "RUNNING" }, data: { status: "FAILED", error: "worker_lost" } });
        const res = await db.tryOnReservation.findUnique({ where: { id: render.reservationId } });
        if (res && (res.status === "HELD" || res.status === "RENDERING")) {
          const pk = await periodKeyFor(res);
          await credits.refund(res.id, "REFUND", db as unknown as TryOnCreditsDb, pk);
        }
      } catch (err) {
        log.error(`[try-on] lost-render refund ${render.id} failed`, err);
      }
    }
  }

  async function photoSweepTick(): Promise<void> {
    // Result objects live exactly as long as their photo's retention window.
    const s = await settings.getDefaults();
    const cutoff = new Date(now().getTime() - s.resultRetentionHours * 3_600_000);
    // Only renders that still HAVE result keys — clearing them after delete
    // makes the sweep self-terminating (no rescanning the same rows forever).
    const expiredRenders = await db.tryOnRender.findMany({
      where: { status: "SUCCEEDED", resultKey: { not: null }, reservation: { confirmedAt: { lte: cutoff } } },
      take: 50,
    });
    for (const render of expiredRenders) {
      for (const key of [render.resultKey, render.resultThumbKey].filter(Boolean) as string[]) {
        try {
          await deleteObject(key);
        } catch {
          /* sweep is best-effort; missing objects are fine */
        }
      }
      await db.tryOnRender.updateMany({
        where: { id: render.id, resultKey: render.resultKey },
        data: { resultKey: null, resultThumbKey: null },
      });
    }
    await photos.sweepExpired();
  }

  return [
    { name: "try-on:render-worker", intervalMs: 3_000, lockTtlMs: 60_000, run: () => renderWorkerTick().then(() => undefined) },
    { name: "try-on:reservation-sweeper", intervalMs: 60_000, lockTtlMs: 55_000, run: () => sweeperTick().then(() => undefined) },
    { name: "try-on:photo-sweep", intervalMs: 300_000, lockTtlMs: 120_000, run: () => photoSweepTick().then(() => undefined) },
  ];
}

/** Exported for tests and the reconcile path — run one render tick now. */
export async function runRenderTick(deps: RenderWorkerDeps): Promise<void> {
  const jobs = createTryOnJobs(deps);
  await jobs[0].run({ signal: new AbortController().signal, now: deps.now?.() ?? new Date() });
}
