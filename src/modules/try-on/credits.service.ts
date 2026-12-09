// src/modules/try-on/credits.service.ts
//
// Try-on credit ledger — the ONLY balance source (design §1.9).
// Balances are derived: sum(ledger.delta) per (pool, owner, periodKey)
// minus credits held by active (HELD/RENDERING) reservations. Nothing is
// stored as a counter, so refunds can never drift a balance.
//
// Every mutation carries a unique idempotencyKey — retries are no-ops.
// Prisma is injectable so tests run against a fake client (no DB).

import { isMonthlyPool, tryOnPeriodKey, tryOnPeriodRange } from "./try-on.periods.ts";

export type TryOnPool = "USER_FREE" | "PLAN" | "WALLET" | "TEST" | "GUEST_PLATFORM";
export type LedgerReason = "RESERVE" | "CONFIRM" | "REFUND" | "EXPIRE" | "GRANT" | "ADJUST";

export interface LedgerEntryInput {
  pool: TryOnPool;
  vendorId?: string | null;
  userId?: string | null;
  periodKey?: string; // defaults from pool monthly-ness + now
  delta: number;
  reason: LedgerReason;
  reservationId?: string | null;
  idempotencyKey: string;
  actorUserId?: string | null;
  note?: string | null;
}

export interface BalanceQuery {
  pool: TryOnPool;
  vendorId?: string | null;
  userId?: string | null;
  periodKey?: string; // defaults to current period for the pool
  now?: Date;
}

interface LedgerRow {
  id: string;
  pool: string;
  vendorId: string | null;
  userId: string | null;
  periodKey: string;
  delta: number;
  reason: string;
  reservationId: string | null;
  idempotencyKey: string;
  actorUserId: string | null;
  note: string | null;
  createdAt: Date;
}

interface ReservationRow {
  id: string;
  pool: string;
  vendorId: string;
  userId: string;
  credits: number;
  status: string;
  heldAt: Date;
}

/** Minimal Prisma surface this service needs (real client or fake in tests). */
export interface TryOnCreditsDb {
  tryOnCreditLedger: {
    create(args: { data: LedgerEntryInput & { periodKey: string } }): Promise<LedgerRow>;
    createMany(args: { data: Array<LedgerEntryInput & { periodKey: string }>; skipDuplicates?: boolean }): Promise<{ count: number }>;
    findUnique(args: { where: { idempotencyKey: string } }): Promise<LedgerRow | null>;
    aggregate(args: { where: Record<string, unknown>; _sum: { delta: true } }): Promise<{ _sum: { delta: number | null } }>;
    findMany(args?: { where?: Record<string, unknown>; orderBy?: unknown; take?: number }): Promise<LedgerRow[]>;
  };
  tryOnReservation: {
    aggregate(args: { where: Record<string, unknown>; _sum: { credits: true } }): Promise<{ _sum: { credits: number | null } }>;
    findUnique(args: { where: { id: string } }): Promise<ReservationRow | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  $transaction?<T>(fn: (tx: TryOnCreditsDb) => Promise<T>): Promise<T>;
}

const ACTIVE_HOLD_STATUSES = ["HELD", "RENDERING"] as const;

function periodFor(pool: TryOnPool, periodKey: string | undefined, now: Date): string {
  if (periodKey) return periodKey;
  return tryOnPeriodKey(isMonthlyPool(pool), now);
}

function ownerWhere(q: BalanceQuery): Record<string, unknown> {
  const where: Record<string, unknown> = { pool: q.pool, periodKey: periodFor(q.pool, q.periodKey, q.now ?? new Date()) };
  if (q.vendorId) where.vendorId = q.vendorId;
  if (q.userId) where.userId = q.userId;
  return where;
}

/** UTC heldAt range for a monthly periodKey; null for "ALL". */
function holdPeriodFilter(periodKey: string): Record<string, unknown> | null {
  const range = tryOnPeriodRange(periodKey);
  if (!range) return null;
  return { gte: range.start, lt: range.end };
}

export function createTryOnCreditsService(db: TryOnCreditsDb) {
  /**
   * Insert a ledger row idempotently on the unique idempotencyKey.
   *
   * Implemented as createMany + skipDuplicates → a single
   * `INSERT ... ON CONFLICT DO NOTHING`. This is the only form that is safe
   * in BOTH failure modes that broke the old create+P2002-catch+findUnique:
   *   - inside an interactive $transaction, ANY error aborts the tx (25P02),
   *     so the recovery read was unreachable and every repeated plan-grant
   *     key (`plan-grant:{vendor}:{month}` is re-attempted on each PLAN
   *     selection) crashed the reservation with a 500;
   *   - Prisma `upsert` is SELECT-then-write, not atomic — two concurrent
   *     same-key upserts both INSERT and one still gets P2002 (verified on
   *     real PostgreSQL).
   * ON CONFLICT DO NOTHING never raises an error, returns the existing row
   * via the follow-up findUnique, and writes nothing on duplicate — the
   * ledger stays immutable and every transition keeps its idempotency.
   */
  async function appendLedger(entry: LedgerEntryInput, tx: TryOnCreditsDb = db): Promise<LedgerRow> {
    const periodKey = periodFor(entry.pool, entry.periodKey, new Date());
    await tx.tryOnCreditLedger.createMany({
      data: [{ ...entry, periodKey }],
      skipDuplicates: true,
    });
    const row = await tx.tryOnCreditLedger.findUnique({ where: { idempotencyKey: entry.idempotencyKey } });
    if (!row) throw new Error(`try-on ledger row missing after idempotent insert: ${entry.idempotencyKey}`);
    return row;
  }

  /** Net ledger balance for a pool/owner/period (grants − debits + refunds). */
  async function ledgerBalance(q: BalanceQuery, tx: TryOnCreditsDb = db): Promise<number> {
    const agg = await tx.tryOnCreditLedger.aggregate({
      where: ownerWhere(q),
      _sum: { delta: true },
    });
    return agg._sum.delta ?? 0;
  }

  /** Credits currently held by HELD/RENDERING reservations for this pool/owner/period. */
  async function heldCredits(q: BalanceQuery, tx: TryOnCreditsDb = db): Promise<number> {
    const where: Record<string, unknown> = {
      pool: q.pool,
      status: { in: [...ACTIVE_HOLD_STATUSES] },
    };
    if (q.vendorId) where.vendorId = q.vendorId;
    if (q.userId) where.userId = q.userId;
    const periodFilter = holdPeriodFilter(periodFor(q.pool, q.periodKey, q.now ?? new Date()));
    if (periodFilter) where.heldAt = periodFilter;
    const agg = await tx.tryOnReservation.aggregate({ where, _sum: { credits: true } });
    return agg._sum.credits ?? 0;
  }

  /** Spendable credits = ledger balance − active holds. Never negative in practice. */
  async function available(q: BalanceQuery, tx: TryOnCreditsDb = db): Promise<number> {
    return (await ledgerBalance(q, tx)) - (await heldCredits(q, tx));
  }

  /** Positive GRANT entry (admin wallet grant, test pool top-up). Amount must be a positive integer. */
  async function grantCredits(args: {
    pool: TryOnPool;
    amount: number;
    vendorId?: string | null;
    userId?: string | null;
    periodKey?: string;
    idempotencyKey: string;
    actorUserId?: string | null;
    note?: string | null;
  }, tx: TryOnCreditsDb = db) {
    if (!Number.isInteger(args.amount) || args.amount <= 0) throw new Error("grant amount must be a positive integer");
    return appendLedger({
      pool: args.pool,
      vendorId: args.vendorId ?? null,
      userId: args.userId ?? null,
      periodKey: args.periodKey,
      delta: args.amount,
      reason: "GRANT",
      idempotencyKey: args.idempotencyKey,
      actorUserId: args.actorUserId ?? null,
      note: args.note ?? null,
    }, tx);
  }

  /** RESERVE debit for a held reservation (called inside the reserve transaction). */
  async function recordHold(
    reservation: { id: string; pool: TryOnPool; vendorId: string; userId: string; credits: number; heldAt?: Date },
    tx: TryOnCreditsDb = db,
    periodKey?: string
  ) {
    return appendLedger({
      pool: reservation.pool,
      vendorId: reservation.vendorId,
      userId: reservation.userId,
      periodKey: periodKey ?? (reservation.heldAt ? tryOnPeriodKey(isMonthlyPool(reservation.pool), reservation.heldAt) : undefined),
      delta: -reservation.credits,
      reason: "RESERVE",
      reservationId: reservation.id,
      idempotencyKey: `reserve:${reservation.id}`,
    }, tx);
  }

  /** CONFIRM marker (delta 0 — the debit already happened at RESERVE). Pass the reservation's pool/owner/period. */
  async function recordConfirm(
    reservation: { id: string; pool: TryOnPool; vendorId: string; userId: string; credits: number; heldAt: Date },
    tx: TryOnCreditsDb = db,
    periodKey?: string
  ) {
    return appendLedger({
      pool: reservation.pool,
      vendorId: reservation.vendorId,
      userId: reservation.userId,
      periodKey: periodKey ?? tryOnPeriodKey(isMonthlyPool(reservation.pool), reservation.heldAt),
      delta: 0,
      reason: "CONFIRM",
      reservationId: reservation.id,
      idempotencyKey: `confirm:${reservation.id}`,
    }, tx);
  }

  /**
   * Refund a reservation's hold exactly once. Atomic: the status transition
   * and the +credits ledger entry commit in ONE transaction — a crash between
   * them can no longer leave a REFUNDED reservation with no credit back.
   * Concurrency stays safe via the conditional HELD/RENDERING update + the
   * `refund:{id}`/`expire:{id}` ledger idempotency keys. When the caller
   * already holds a transaction (`tx !== db`) we join it instead of nesting.
   */
  async function refund(reservationId: string, reason: "REFUND" | "EXPIRE" = "REFUND", tx: TryOnCreditsDb = db, periodKey?: string) {
    const run = async (t: TryOnCreditsDb) => {
      const res = await t.tryOnReservation.findUnique({ where: { id: reservationId } });
      if (!res) return { ok: false as const, reason: "NOT_FOUND" };
      if (res.status === "CONFIRMED") return { ok: false as const, reason: "ALREADY_CONFIRMED" };
      if (res.status === "REFUNDED" || res.status === "EXPIRED") return { ok: true as const, already: true };

      const upd = await t.tryOnReservation.updateMany({
        where: { id: reservationId, status: { in: [...ACTIVE_HOLD_STATUSES] } },
        data: { status: reason === "EXPIRE" ? "EXPIRED" : "REFUNDED", refundedAt: new Date() },
      });
      if (upd.count !== 1) return { ok: true as const, already: true };

      // The refund must land in the SAME period bucket the RESERVE debit hit —
      // otherwise a hold placed in month M and refunded in M+1 would leave M
      // permanently debited and M+1 credited (drift). Default derives from
      // heldAt; callers with an explicit bucket (e.g. plan rollover "ALL")
      // pass periodKey.
      await appendLedger({
        pool: res.pool as TryOnPool,
        vendorId: res.vendorId,
        userId: res.userId,
        periodKey: periodKey ?? tryOnPeriodKey(isMonthlyPool(res.pool), res.heldAt),
        delta: res.credits,
        reason,
        reservationId: res.id,
        idempotencyKey: `${reason.toLowerCase()}:${res.id}`,
      }, t);
      return { ok: true as const, refunded: res.credits };
    };
    if (tx === db && typeof db.$transaction === "function") {
      return db.$transaction((inner) => run(inner));
    }
    return run(tx);
  }

  return { appendLedger, ledgerBalance, heldCredits, available, grantCredits, recordHold, recordConfirm, refund };
}
