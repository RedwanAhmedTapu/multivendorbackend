// src/modules/try-on/reservations.service.ts
//
// The credit flow (design §3). One reservation = one idempotent credit hold:
//
//   POST /reservations → resolve → entitlement → pick pool → tx(RESERVE+hold)
//   → render QUEUED → worker renders → CONFIRM or REFUND/EXPIRE.
//
// Pool order (confirmed): USER_FREE (platform-funded first N tries/user/month)
// → PLAN (vendor's monthly package credits) → WALLET (admin-granted vendor
// credits). TEST is admin-only (test-render endpoint). GUEST_PLATFORM is
// designed but unused in v1 (login required).
//
// PLAN credits are modelled as a lazy monthly GRANT: the first PLAN try of a
// Dhaka month writes `plan-grant:{vendorId}:{YYYY-MM}` for the package's
// config.credits amount, so the ledger stays the single balance source.
// planCreditRollover=true stores PLAN entries under periodKey "ALL" so
// unused credits accumulate; false (default) resets monthly.
//
// All balance reads inside the reserve transaction run at SERIALIZABLE so
// two concurrent tries cannot both pass the same last-credit check.

import { randomUUID } from "node:crypto";
import { isMonthlyPool, tryOnPeriodKey, tryOnPeriodRange } from "./try-on.periods.ts";
import { createTryOnCreditsService, type TryOnCreditsDb, type TryOnPool } from "./credits.service.ts";
import type { TryOnSettingsService } from "./settings.service.ts";
import type { EntitlementLike, TryOnEligibility } from "./eligibility.ts";
import { resolveEligibility, type EligibilityDb } from "./eligibility.ts";
import { resolveTryOnProvider, type ResolvedProvider } from "./providers/registry.ts";
import type { TryOnType } from "./providers/adapter.ts";

export type ReservationStatus = "HELD" | "RENDERING" | "CONFIRMED" | "REFUNDED" | "EXPIRED";

export interface ReservationRow {
  id: string;
  idempotencyKey: string;
  userId: string;
  vendorId: string;
  productId: string;
  tryOnType: string;
  photoId: string;
  providerId: string | null;
  pool: string;
  credits: number;
  status: string;
  providerJobId: string | null;
  failureReason: string | null;
  heldAt: Date;
  confirmedAt: Date | null;
  refundedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface RenderRow {
  id: string;
  reservationId: string;
  providerId: string;
  providerJobId: string | null;
  status: string;
  resultKey: string | null;
  resultThumbKey: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Full DB surface for the reservation flow. Structurally a superset of
 * TryOnCreditsDb + EligibilityDb — the credits service is invoked with
 * `tx as unknown as TryOnCreditsDb` casts since every method it needs is present.
 */
export interface ReservationsDb {
  tryOnCreditLedger: {
    create(args: { data: Record<string, unknown> }): Promise<any>;
    findUnique(args: { where: { idempotencyKey: string } }): Promise<any>;
    aggregate(args: { where: Record<string, unknown>; _sum: { delta: true } }): Promise<{ _sum: { delta: number | null } }>;
    findMany(args?: { where?: Record<string, unknown>; orderBy?: unknown; take?: number }): Promise<any[]>;
  };
  tryOnReservation: {
    create(args: { data: Record<string, unknown> }): Promise<ReservationRow>;
    findUnique(args: { where: Record<string, unknown> }): Promise<ReservationRow | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<ReservationRow | null>;
    findMany(args: { where: Record<string, unknown>; take?: number; orderBy?: unknown }): Promise<ReservationRow[]>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<ReservationRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    aggregate(args: { where: Record<string, unknown>; _sum: { credits: true } }): Promise<{ _sum: { credits: number | null } }>;
  };
  tryOnRender: {
    create(args: { data: Record<string, unknown> }): Promise<RenderRow>;
    findUnique(args: { where: Record<string, unknown> }): Promise<RenderRow | null>;
    findMany(args: { where: Record<string, unknown>; take?: number; orderBy?: unknown }): Promise<RenderRow[]>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<RenderRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  userTryOnPhoto: {
    findUnique(args: { where: { id: string } }): Promise<any>;
    findFirst(args: { where: Record<string, unknown> }): Promise<any>;
    findMany(args: { where: Record<string, unknown>; take?: number }): Promise<any[]>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<any>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    create(args: { data: Record<string, unknown> }): Promise<any>;
  };
  productTryOnAsset: {
    findFirst(args: { where: Record<string, unknown>; orderBy?: unknown }): Promise<any>;
    findMany(args: { where: Record<string, unknown>; orderBy?: unknown }): Promise<any[]>;
  };
  product: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<any>;
  };
  category: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<any>;
  };
  categoryTryOnConfig: {
    findMany(args: { where: { categoryId: { in: string[] } } }): Promise<any[]>;
  };
  $transaction?<T>(fn: (tx: ReservationsDb) => Promise<T>, opts?: { isolationLevel?: string; maxWait?: number; timeout?: number }): Promise<T>;
}

export interface TryOnError extends Error {
  code?: string;
  status?: number;
  details?: unknown;
}

function coded(message: string, code: string, status: number, details?: unknown): TryOnError {
  const e = new Error(message) as TryOnError;
  e.code = code;
  e.status = status;
  e.details = details;
  return e;
}

// Pools whose RESERVE debits count against platformMonthlyBudgetCredits:
// platform-funded shopper pools only. TEST renders are admin tooling and
// must never consume the budget that gates real USER_FREE tries.
const BUDGET_POOLS: TryOnPool[] = ["USER_FREE", "GUEST_PLATFORM"];
const ACTIVE = ["HELD", "RENDERING"] as const;

export function createTryOnReservationsService(deps: {
  db: ReservationsDb;
  credits?: ReturnType<typeof createTryOnCreditsService>;
  settings: TryOnSettingsService;
  entitlementFor: (vendorId: string) => Promise<EntitlementLike>;
  resolveProvider?: typeof resolveTryOnProvider;
  now?: () => Date;
  /** Called after a reservation is committed so renders start promptly. */
  onReserved?: (reservationId: string) => void;
}) {
  const { db, settings } = deps;
  const credits = deps.credits ?? createTryOnCreditsService(db as unknown as TryOnCreditsDb);
  const resolveProvider = deps.resolveProvider ?? resolveTryOnProvider;
  const now = deps.now ?? (() => new Date());

  /** Ledger periodKey a reservation's entries must use (plan rollover aware). */
  async function periodKeyFor(res: Pick<ReservationRow, "pool" | "heldAt">): Promise<string> {
    if (res.pool === "PLAN") {
      const s = await settings.getDefaults();
      if (s.planCreditRollover) return "ALL";
    }
    return tryOnPeriodKey(isMonthlyPool(res.pool), res.heldAt);
  }

  /** Net platform spend (RESERVE debits) in the current Dhaka month, credits. */
  async function platformSpendThisMonth(tx: ReservationsDb = db): Promise<number> {
    const s = await settings.getDefaults();
    const monthKey = tryOnPeriodKey(true, now());
    const range = tryOnPeriodRange(monthKey);
    if (!range) return 0;
    const agg = await (tx).tryOnCreditLedger.aggregate({
      where: {
        pool: { in: BUDGET_POOLS },
        reason: "RESERVE",
        createdAt: { gte: range.start, lt: range.end },
      },
      _sum: { delta: true },
    });
    const spent = -(agg._sum.delta ?? 0);
    const cap = s.platformMonthlyBudgetCredits;
    return cap > 0 ? Math.min(spent, cap) : spent;
  }

  async function platformBudgetRemaining(tx: ReservationsDb = db): Promise<number> {
    const s = await settings.getDefaults();
    if (s.platformMonthlyBudgetCredits <= 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, s.platformMonthlyBudgetCredits - (await platformSpendThisMonth(tx)));
  }

  /** Free tries already consumed by this user in the current Dhaka month. */
  async function freeTriesUsed(userId: string, tx: ReservationsDb = db): Promise<number> {
    const range = tryOnPeriodRange(tryOnPeriodKey(true, now()));
    if (!range) return 0;
    return tx.tryOnReservation.count({
      where: {
        userId,
        pool: "USER_FREE",
        status: { notIn: ["REFUNDED", "EXPIRED"] },
        heldAt: { gte: range.start, lt: range.end },
      },
    });
  }

  /** Lazy monthly PLAN grant — idempotent per vendor per Dhaka month. */
  async function ensurePlanGrant(vendorId: string, cap: number, tx: ReservationsDb) {
    if (cap <= 0) return;
    const s = await settings.getDefaults();
    const monthKey = tryOnPeriodKey(true, now());
    const periodKey = s.planCreditRollover ? "ALL" : monthKey;
    await credits.grantCredits(
      {
        pool: "PLAN",
        amount: cap,
        vendorId,
        periodKey,
        idempotencyKey: `plan-grant:${vendorId}:${monthKey}`,
        note: `monthly plan credits ${monthKey}`,
      },
      tx as unknown as TryOnCreditsDb
    );
  }

  interface PoolChoice {
    pool: TryOnPool;
    periodKey: string;
    planCap: number | null;
  }

  /** Pick the first pool with sufficient credits, in USER_FREE→PLAN→WALLET order. */
  async function selectPool(args: {
    userId: string;
    vendorId: string;
    tryOnType: string;
    cost: number;
    entitlement: EntitlementLike;
    categoryFreeTries: number | null;
    tx: ReservationsDb;
  }): Promise<PoolChoice | { error: TryOnError }> {
    const { userId, vendorId, cost, entitlement, tx } = args;
    const s = await settings.getDefaults();
    const monthKey = tryOnPeriodKey(true, now());
    let platformBlocked = false;

    // a) USER_FREE — platform-funded first N tries per user per month.
    if (s.userFreeEnabled) {
      const used = await freeTriesUsed(userId, tx);
      const limit = args.categoryFreeTries ?? (await settings.effectiveUserFreeLimit(vendorId));
      const budgetLeft = await platformBudgetRemaining(tx);
      if (used < limit && budgetLeft >= cost) {
        return { pool: "USER_FREE", periodKey: monthKey, planCap: null };
      }
      if (used < limit && budgetLeft < cost) platformBlocked = true;
      // used >= limit → silently fall through to vendor-funded pools.
    }

    // b) PLAN — vendor's monthly package credits (lazy grant model).
    const rawCap = entitlement.limits?.credits;
    const planCap = rawCap === null ? null : typeof rawCap === "number" && rawCap > 0 ? rawCap : 0;
    if (planCap === null || planCap > 0) {
      const periodKey = s.planCreditRollover ? "ALL" : monthKey;
      if (planCap !== null) await ensurePlanGrant(vendorId, planCap, tx);
      const avail = planCap === null ? Number.POSITIVE_INFINITY : await credits.available({ pool: "PLAN", vendorId, periodKey }, tx as unknown as TryOnCreditsDb);
      if (avail >= cost) return { pool: "PLAN", periodKey, planCap };
    }

    // c) WALLET — admin-granted vendor credits (lifetime pool).
    const walletAvail = await credits.available({ pool: "WALLET", vendorId, periodKey: "ALL" }, tx as unknown as TryOnCreditsDb);
    if (walletAvail >= cost) return { pool: "WALLET", periodKey: "ALL", planCap };

    if (platformBlocked) {
      return { error: coded("Platform monthly try-on budget exhausted", "PLATFORM_BUDGET_EXHAUSTED", 429) };
    }
    return { error: coded("Insufficient try-on credits", "INSUFFICIENT_CREDITS", 429) };
  }

  /** Full POST /reservations flow. Throws TryOnError with .status/.code. */
  async function createReservation(args: {
    userId: string;
    productId: string;
    photoId: string;
    type: string;
    idempotencyKey: string;
    /** Admin test-render path: forces the TEST pool, skips USER_FREE/PLAN/WALLET. */
    forcePool?: "TEST";
  }): Promise<{ reservation: ReservationRow; replayed: boolean }> {
    const { userId, productId, photoId, type, idempotencyKey } = args;

    // 1. Idempotent replay — same key returns the same reservation, no re-debit.
    const existing = await db.tryOnReservation.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (existing.userId !== userId) throw coded("Idempotency key belongs to another user", "IDEMPOTENCY_CONFLICT", 409);
      return { reservation: existing, replayed: true };
    }

    // 2. Resolve eligibility (category chain, assets, entitlement).
    const s = await settings.getDefaults();
    const elig = await resolveEligibility(db as unknown as EligibilityDb, {
      productId,
      enabledTypes: s.enabledTypes,
      costFor: (t) => s.costs[t] ?? 1,
      entitlementFor: deps.entitlementFor,
    });
    if (!elig.enabled || !elig.tryOnType) {
      const status = elig.reason === "PRODUCT_NOT_FOUND" ? 404 : elig.reason === "ASSET_MISSING" ? 409 : 403;
      throw coded(`Try-on not available: ${elig.reason}`, elig.reason ?? "NOT_ELIGIBLE", status);
    }
    if (args.type && args.type !== elig.tryOnType) {
      throw coded(`Try-on type mismatch (expected ${elig.tryOnType})`, "TYPE_MISMATCH", 400);
    }
    const tryOnType = elig.tryOnType as TryOnType;
    const cost = elig.costCredits > 0 ? elig.costCredits : 1;

    // 3. Photo must belong to the user and be live.
    const photo = await db.userTryOnPhoto.findUnique({ where: { id: photoId } });
    if (!photo || photo.userId !== userId || photo.deletedAt || photo.expiresAt <= now()) {
      throw coded("Photo not found or expired", "PHOTO_UNAVAILABLE", 410);
    }

    // 4. READY garment/texture asset with its R2 key for the provider.
    const asset = await db.productTryOnAsset.findFirst({
      where: { productId, status: "READY", assetType: { in: elig.assets.map((a) => a.assetType) } },
      orderBy: { createdAt: "desc" },
    });
    if (!asset?.r2Key) throw coded("Try-on asset missing", "ASSET_MISSING", 409);

    // 5. Provider resolution — category config first, then fallback chain.
    const provider = await resolveProvider({
      providerId: elig.providerId,
      fallbackProviderId: elig.fallbackProviderId,
    }, db as any);
    if (!provider) throw coded("No try-on provider configured", "PROVIDER_UNAVAILABLE", 503);

    // 6. Entitlement gate — 402 semantics shared with requireFeature.
    if (!elig.entitlement) throw coded("entitlement missing", "FEATURE_NOT_IN_PLAN", 402);
    if (!elig.entitlement.allowed) {
      throw coded(
        elig.entitlement.reason === "SUBSCRIPTION_INACTIVE"
          ? "This feature needs an active FinixMart plan"
          : "Your current plan doesn't include this feature",
        elig.entitlement.reason ?? "FEATURE_NOT_IN_PLAN",
        402
      );
    }
    // Plan-level type allowlist: package feature config may carry boolean
    // limitDefs per type (apparel/beauty/surface). Missing key = allowed.
    const typeFlag = elig.entitlement.limits?.[tryOnType.toLowerCase()];
    if (typeFlag === false) {
      throw coded(`Plan does not include ${tryOnType} try-on`, "TYPE_NOT_IN_PLAN", 402);
    }

    // 7. TEST pool for admin renders; otherwise normal pool selection.
    const txFn = async (tx: ReservationsDb) => {
      let choice: PoolChoice;
      if (args.forcePool === "TEST") {
        choice = { pool: "TEST", periodKey: "ALL", planCap: null };
      } else {
        const picked = await selectPool({
          userId,
          vendorId: elig.vendorId!,
          tryOnType,
          cost,
          entitlement: elig.entitlement!,
          categoryFreeTries: elig.categoryConfig?.freeTriesPerMonth ?? null,
          tx,
        });
        if ("error" in picked) throw picked.error;
        choice = picked;
      }

      // TEST pool is vendor-scoped (admin grants target the vendor's test
      // bucket); the shopper/admin userId is recorded on the reservation for
      // audit but does not partition the balance.
      if (choice.pool === "TEST") {
        const avail = await credits.available({ pool: "TEST", vendorId: elig.vendorId!, periodKey: "ALL" }, tx as unknown as TryOnCreditsDb);
        if (avail < cost) throw coded("Test credit pool exhausted", "INSUFFICIENT_TEST_CREDITS", 429);
      }

      const at = now();
      const reservation = await tx.tryOnReservation.create({
        data: {
          id: randomUUID(),
          idempotencyKey,
          userId,
          vendorId: elig.vendorId!,
          productId,
          tryOnType,
          photoId,
          providerId: provider.row.id,
          pool: choice.pool,
          credits: cost,
          status: "RENDERING",
          expiresAt: new Date(at.getTime() + (await settings.getDefaults()).reservationTtlMinutes * 60_000),
        },
      });
      await tx.tryOnRender.create({
        data: { reservationId: reservation.id, providerId: provider.row.id, status: "QUEUED" },
      });
      await credits.recordHold(
        { id: reservation.id, pool: choice.pool as TryOnPool, vendorId: reservation.vendorId, userId, credits: cost, heldAt: at },
        tx as unknown as TryOnCreditsDb,
        choice.periodKey
      );
      return reservation;
    };

    let reservation: ReservationRow;
    try {
      if (db.$transaction) {
        reservation = await db.$transaction(txFn, { isolationLevel: "Serializable", maxWait: 5000, timeout: 15000 });
      } else {
        reservation = await txFn(db);
      }
    } catch (err: any) {
      if (err?.code === "P2002") {
        // Concurrent same-key insert lost the race — return the winner.
        const winner = await db.tryOnReservation.findUnique({ where: { idempotencyKey } });
        if (winner) return { reservation: winner, replayed: true };
      }
      throw err;
    }

    deps.onReserved?.(reservation.id);
    return { reservation, replayed: false };
  }

  /** Reconcile-on-read: expire stale holds inline so credits never stick. */
  async function reconcile(reservation: ReservationRow): Promise<ReservationRow> {
    const s = await settings.getDefaults();
    const stale = reservation.status === "HELD" || reservation.status === "RENDERING";
    if (!stale) return reservation;

    const render = await db.tryOnRender.findUnique({ where: { reservationId: reservation.id } });
    const renderStale =
      render?.status === "RUNNING" &&
      now().getTime() - render.updatedAt.getTime() > s.renderTimeoutMs + 30_000;

    if (reservation.expiresAt <= now() || renderStale) {
      const pk = await periodKeyFor(reservation);
      await credits.refund(reservation.id, reservation.expiresAt <= now() ? "EXPIRE" : "REFUND");
      if (render && render.status !== "SUCCEEDED" && render.status !== "FAILED") {
        await db.tryOnRender.updateMany({
          where: { id: render.id, status: { in: ["QUEUED", "RUNNING"] } },
          data: { status: "FAILED", error: renderStale ? "worker_lost" : "reservation_expired" },
        });
      }
      const fresh = await db.tryOnReservation.findUnique({ where: { id: reservation.id } });
      return fresh ?? reservation;
    }
    return reservation;
  }

  async function getForViewer(id: string, viewer: { userId: string; isAdmin: boolean }) {
    let res = await db.tryOnReservation.findUnique({ where: { id } });
    if (!res) return null;
    if (!viewer.isAdmin && res.userId !== viewer.userId) return null;
    res = await reconcile(res);
    return res;
  }

  /** Public shape for GET /reservations/:id — adds presigned result when CONFIRMED. */
  async function describe(reservation: ReservationRow, presign?: (key: string) => Promise<string>) {
    const render = await db.tryOnRender.findUnique({ where: { reservationId: reservation.id } });
    let resultUrl: string | null = null;
    let thumbUrl: string | null = null;
    if (reservation.status === "CONFIRMED" && render?.resultKey && presign) {
      [resultUrl, thumbUrl] = await Promise.all([
        presign(render.resultKey).catch(() => null),
        render.resultThumbKey ? presign(render.resultThumbKey).catch(() => null) : Promise.resolve(null),
      ]);
    }
    return {
      id: reservation.id,
      status: reservation.status,
      tryOnType: reservation.tryOnType,
      credits: reservation.credits,
      pool: reservation.pool,
      providerJobId: reservation.providerJobId,
      failureReason: reservation.failureReason,
      heldAt: reservation.heldAt,
      confirmedAt: reservation.confirmedAt,
      refundedAt: reservation.refundedAt,
      expiresAt: reservation.expiresAt,
      resultUrl,
      thumbUrl,
      renderStatus: render?.status ?? null,
    };
  }

  return {
    createReservation,
    getForViewer,
    describe,
    reconcile,
    periodKeyFor,
    platformBudgetRemaining,
    freeTriesUsed,
    _internals: { selectPool, platformSpendThisMonth },
  };
}

export type TryOnReservationsService = ReturnType<typeof createTryOnReservationsService>;
