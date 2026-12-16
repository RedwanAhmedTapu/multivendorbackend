// src/modules/payouts/payout.service.ts
//
// Vendor payout scheduling, approval, export, payment, failure and reversal on
// top of the existing ledger.
//
// Invariants
//   - What FinixMart owes a vendor is VendorPayable.balance (ledger-derived,
//     already net of commission, refunds, returns, chargebacks and earlier
//     payouts). Nothing here recomputes sales or commission.
//   - Ledger credits inside the hold window (max(settlement delay, refund
//     window)) and amounts already in open batch items (PENDING / APPROVED /
//     HELD) are not payable.
//   - Only VERIFIED, active, non-card payout accounts are payable. A vendor
//     without one is excluded with reason NO_VERIFIED_ACCOUNT, never turned
//     into a HELD item at draft time.
//   - A vendor appears at most once per batch (@@unique) and never in two open
//     items at once (open items are subtracted from what is available).
//   - Lifecycle: DRAFT -> PENDING_APPROVAL -> APPROVED -> EXPORTED ->
//     PARTIALLY_PAID / PAID / FAILED. A manual batch is approved by a different
//     admin than the one who created it (maker-checker); system batches are
//     created by the system actor and still need a human admin.
//   - The account snapshot is refreshed + audited while the batch is still
//     DRAFT / PENDING_APPROVAL and frozen afterwards (trigger). Approval
//     records approvedSnapshotHash over the membership it approved.
//   - No money moves automatically: auto mode only drafts PENDING_APPROVAL
//     batches. An admin exports the bank sheet, pays outside the system, then
//     marks each item paid with a transfer reference, a trxId and at least one
//     receipt image/PDF (or an explicit waiver). Marking paid posts the paired
//     payout voucher (idempotency VENDOR_PAYOUT:<itemId>), which is the only
//     thing that reduces VendorPayable.balance.
//   - A failed transfer is recorded, then — only once the bank confirms the
//     return — a dedicated payout reversal voucher restores the balance. The
//     generic accounting reversal is never used for payout vouchers.
//   - Every change writes an immutable PayoutAuditLog row.
//   - Subscription billing is a separate flow: nothing here reads or writes it.

import { createHash, randomBytes } from "node:crypto";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma, prismaDirect } from "../../config/prisma.ts";
import { notifyAdmins, recordNotification } from "../../lib/notify.ts";
import {
  PAYOUT_CYCLES,
  PAYOUT_SETTING_KEY,
  batchNumberFor,
  computeEligibility,
  effectiveRule,
  holdWindowStart,
  isPayoutDay,
  maskAccountNumber,
  nextPayoutDate,
  parsePayoutPolicy,
  periodKeyFor,
  validatePayoutPolicy,
  type EffectiveRule,
  type PayoutCycleKind,
  type PayoutPolicy,
} from "./payout.rules.ts";
import {
  accountHolder,
  accountSnapshot,
  accountUsable,
  changedIdentityFields,
  membershipHash,
  rawAccountNumber,
  resolvePayoutAccount,
  validateAccountInput,
  type VendorAccountRow,
} from "./payout.accounts.ts";
import { buildBatchWorkbook, buildStatementWorkbook } from "./payout.export.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PayoutDb = any;

export class PayoutError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 400, code = "PAYOUT_ERROR") {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Internal signal: the claim succeeded but the voucher is held for approval,
 *  so the transaction (claim included) must roll back and keep only the draft. */
class PayoutVoucherPending extends Error {
  voucherId: string | null;
  constructor(voucherId: string | null) {
    super("The payout voucher is waiting for accounting approval");
    this.voucherId = voucherId;
  }
}

export interface Actor {
  userId: string;
  name?: string | null;
}

/** Posts the ledger payout voucher; must be idempotent per item id.
 *  `db` is a caller-owned transaction client: when present the poster must
 *  write through it so the voucher shares the payout transaction. */
export type PostPayoutVoucher = (input: { payoutItemId: string; vendorId: string; amount: Decimal; payoutDate: Date; createdBy: string; db?: any }) => Promise<{ voucherId: string | null; pendingApproval?: boolean }>;

/** Posts the dedicated payout reversal voucher; must be idempotent per item id. */
export type PostPayoutReversal = (input: { payoutItemId: string; vendorId: string; amount: Decimal; reversalDate: Date; reason: string; createdBy: string }) => Promise<{ voucherId: string | null; pendingApproval?: boolean }>;

/** Stores a proof file privately and returns its R2 key, content hash and size. */
export type UploadProof = (input: { itemId: string; vendorId: string; file: Buffer; mimeType: string; filename: string }) => Promise<{ key: string; hash: string; size: number }>;

const OPEN_ITEM = ["PENDING", "APPROVED", "HELD"];
const LIVE_ITEM = ["PENDING", "APPROVED", "HELD", "PAID", "FAILED", "REVERSED"];
const FILE_PROOF = ["RECEIPT_IMAGE", "RECEIPT_PDF", "BANK_SLIP"];
const PROOF_TYPES = [...FILE_PROOF, "TRX_ID"];
const IMAGE_MIME = ["image/jpeg", "image/png", "image/webp"];
const PROOF_MAX_BYTES = 10 * 1024 * 1024;
const DAY = 86_400_000;
const dec = (v: unknown) => new Decimal(v === null || v === undefined ? 0 : String(v));
const reasonOf = (v: unknown, min = 3, field = "reason") => {
  if (typeof v !== "string" || v.trim().length < min) throw new PayoutError(`A ${field} (at least ${min} characters) is required`, 400, "VALIDATION");
  return v.trim().slice(0, 500);
};
const dateOf = (v: unknown, field: string) => {
  const d = typeof v === "string" || v instanceof Date ? new Date(v as string) : null;
  if (!d || Number.isNaN(d.getTime())) throw new PayoutError(`${field} must be a date`, 400, "VALIDATION");
  return d;
};
const asArray = (v: unknown): string[] | undefined => {
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof v === "string" && v.trim()) return v.split(",").map((s) => s.trim()).filter(Boolean);
  return undefined;
};
const cleanText = (v: unknown, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * Row locks in the documented order batch -> item -> vendor payable. The fake
 * DB used by the DB-free tests exposes no $queryRawUnsafe, so the lock is a
 * no-op there; real Prisma runs the documented SELECT ... FOR UPDATE.
 */
const LOCK_SQL = {
  batch: `SELECT "id" FROM "payout_batches" WHERE "id" = $1 FOR UPDATE`,
  item: `SELECT "id" FROM "payout_batch_items" WHERE "id" = $1 FOR UPDATE`,
  payable: `SELECT "vendorId" FROM "vendor_payables" WHERE "vendorId" = $1 FOR UPDATE`,
};

export function createPayoutService(deps: { db?: PayoutDb; txDb?: PayoutDb; postVoucher?: PostPayoutVoucher; postPayoutReversal?: PostPayoutReversal; uploadProof?: UploadProof; signProof?: (key: string, expiresIn?: number) => Promise<string>; now?: () => Date } = {}) {
  const db: PayoutDb = deps.db ?? prisma;
  const txDb: PayoutDb = deps.txDb ?? deps.db ?? prismaDirect;
  const clock = deps.now ?? (() => new Date());
  const postVoucher: PostPayoutVoucher =
    deps.postVoucher ??
    (async ({ db, ...input }) => {
      const { AccountingService } = await import("../../services/accounting.services.ts");
      const out: any = await new AccountingService().createVendorPayoutVoucher(input, db);
      return { voucherId: out?.vendor?.id ?? out?.platform?.id ?? null, pendingApproval: Boolean(out?.pendingApproval) };
    });
  const postReversal: PostPayoutReversal =
    deps.postPayoutReversal ??
    (async (input) => {
      const { AccountingService } = await import("../../services/accounting.services.ts");
      const out: any = await new AccountingService().createVendorPayoutReversalVoucher(input);
      return { voucherId: out?.vendor?.id ?? out?.platform?.id ?? null, pendingApproval: Boolean(out?.pendingApproval) };
    });
  const uploadProof: UploadProof =
    deps.uploadProof ??
    (async (input) => {
      const { uploadToR2 } = await import("../../lib/cloudflare-r2.ts");
      const ext = /\.([a-z0-9]{1,8})$/i.exec(input.filename)?.[1]?.toLowerCase() ?? (input.mimeType === "application/pdf" ? "pdf" : "bin");
      const key = `payouts/${input.vendorId}/${input.itemId}/${Date.now()}-${randomBytes(6).toString("hex")}.${ext}`;
      await uploadToR2({ file: input.file, key, contentType: input.mimeType, vendorId: input.vendorId });
      return { key, hash: createHash("sha256").update(input.file).digest("hex"), size: input.file.length };
    });
  const signProof: (key: string, expiresIn?: number) => Promise<string> =
    deps.signProof ??
    (async (key, expiresIn = 600) => {
      const { getSignedR2Url } = await import("../../lib/cloudflare-r2.ts");
      return getSignedR2Url(key, expiresIn);
    });

  async function lock(tx: PayoutDb, kind: keyof typeof LOCK_SQL, id: string) {
    const fn = tx?.$queryRawUnsafe;
    if (typeof fn !== "function") return;
    await fn.call(tx, LOCK_SQL[kind], id);
  }

  async function audit(tx: PayoutDb, entity: string, entityId: string, action: string, before: unknown, after: unknown, actor: Actor | null) {
    await tx.payoutAuditLog.create({ data: { entity, entityId, action, before: before ?? undefined, after: after ?? undefined, actorUserId: actor?.userId ?? null, actorName: actor?.name ?? null } });
  }

  async function systemActorId(tx: PayoutDb = db): Promise<string | null> {
    const row = await tx.user.findFirst({ where: { isSystemActor: true }, select: { id: true } });
    return row?.id ?? null;
  }

  // ─── policy, cycle settings and vendor rules ────────────────────────────

  async function getPolicy(): Promise<PayoutPolicy> {
    const row = await db.platformSettings.findUnique({ where: { key: PAYOUT_SETTING_KEY } });
    return parsePayoutPolicy(row?.value);
  }

  /** Mandatory audit reason for any payout schedule/policy change (>=30 chars, trimmed). */
  const PAYOUT_REASON_MIN = 30;
  function requireReason(input: any): string {
    const reason = String(input?.reason ?? "").trim();
    if (reason.length < PAYOUT_REASON_MIN) {
      throw new PayoutError(`A reason is required for payout setting changes (minimum ${PAYOUT_REASON_MIN} characters)`, 400, "VALIDATION");
    }
    return reason;
  }

  async function setPolicy(input: unknown, actor: Actor) {
    const reason = requireReason(input);
    const v = validatePayoutPolicy(input);
    if (!v.ok) throw new PayoutError(v.message, 400, "VALIDATION");
    const before = await getPolicy();
    await txDb.$transaction(async (tx: PayoutDb) => {
      const value = JSON.stringify(v.value);
      await tx.platformSettings.upsert({ where: { key: PAYOUT_SETTING_KEY }, update: { value }, create: { key: PAYOUT_SETTING_KEY, value, note: "Vendor payout policy" } });
      await audit(tx, "PayoutPolicy", PAYOUT_SETTING_KEY, "POLICY_UPDATED", before, { ...v.value, changeReason: reason }, actor);
    });
    return v.value;
  }

  /** Cycle-level schedule override merged over the platform policy. */
  function applyCycleSetting(policy: PayoutPolicy, row: any, cycle: PayoutCycleKind): PayoutPolicy {
    if (!row) return { ...policy, cycle };
    return {
      ...policy,
      cycle,
      weekday: row.runWeekday ?? policy.weekday,
      monthDays: row.runMonthDay ? [row.runMonthDay] : policy.monthDays,
      minThreshold: row.minThreshold !== null && row.minThreshold !== undefined ? dec(row.minThreshold).toFixed(2) : policy.minThreshold,
      settlementDelayDays: row.holdDays ?? policy.settlementDelayDays,
    };
  }

  function defaultCycleRow(cycle: PayoutCycleKind, policy: PayoutPolicy) {
    return {
      cycle,
      active: policy.cycle === cycle,
      runWeekday: null as number | null,
      runMonthDay: null as number | null,
      runTimeLocal: "10:00",
      cutoffTimeLocal: null as string | null,
      minThreshold: null as string | null,
      holdDays: null as number | null,
      lastChangeReason: null as string | null,
    };
  }

  async function getCycleSettings() {
    const [policy, rows] = await Promise.all([getPolicy(), db.payoutCycleSetting.findMany({ orderBy: { cycle: "asc" } })]);
    const byCycle = new Map<string, any>(rows.map((r: any) => [r.cycle, r]));
    return {
      policy,
      cycles: PAYOUT_CYCLES.map((cycle) => {
        const row = byCycle.get(cycle);
        const base = defaultCycleRow(cycle, policy);
        if (!row) return base;
        return {
          cycle,
          active: row.active !== false,
          runWeekday: row.runWeekday ?? null,
          runMonthDay: row.runMonthDay ?? null,
          runTimeLocal: row.runTimeLocal ?? "10:00",
          cutoffTimeLocal: row.cutoffTimeLocal ?? null,
          minThreshold: row.minThreshold === null || row.minThreshold === undefined ? null : dec(row.minThreshold).toFixed(2),
          holdDays: row.holdDays ?? null,
          lastChangeReason: row.lastChangeReason ?? null,
        };
      }),
    };
  }

  async function setCycleSetting(cycleRaw: string, input: any, actor: Actor) {
    const cycle = String(cycleRaw ?? "").toUpperCase() as PayoutCycleKind;
    if (!PAYOUT_CYCLES.includes(cycle)) throw new PayoutError("Unknown payout cycle", 400, "VALIDATION");
    const i = input ?? {};
    const reason = requireReason(i);
    const intOrNull = (v: unknown, lo: number, hi: number, field: string) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new PayoutError(`${field} must be ${lo} to ${hi}`, 400, "VALIDATION");
      return n;
    };
    const timeOrNull = (v: unknown, field: string) => {
      if (v === null || v === undefined || v === "") return null;
      const s = String(v);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new PayoutError(`${field} must be HH:MM`, 400, "VALIDATION");
      return s;
    };
    let minThreshold: string | null = null;
    if (i.minThreshold !== null && i.minThreshold !== undefined && i.minThreshold !== "") {
      const t = dec(i.minThreshold);
      if (t.isNaN() || t.lessThan(0) || t.greaterThan(10_000_000)) throw new PayoutError("Minimum threshold must be 0 to 10,000,000", 400, "VALIDATION");
      minThreshold = t.toFixed(2);
    }
    const data = {
      runWeekday: intOrNull(i.runWeekday, 0, 6, "Run weekday"),
      runMonthDay: intOrNull(i.runMonthDay, 1, 31, "Run month day"),
      runTimeLocal: timeOrNull(i.runTimeLocal, "Run time") ?? "10:00",
      cutoffTimeLocal: timeOrNull(i.cutoffTimeLocal, "Cutoff time"),
      minThreshold,
      holdDays: intOrNull(i.holdDays, 0, 365, "Hold days"),
      active: typeof i.active === "boolean" ? i.active : true,
      updatedById: actor.userId,
      lastChangeReason: reason,
    };
    return txDb.$transaction(async (tx: PayoutDb) => {
      const before = await tx.payoutCycleSetting.findUnique({ where: { cycle } });
      const row = await tx.payoutCycleSetting.upsert({ where: { cycle }, update: data, create: { cycle, createdById: actor.userId, ...data } });
      await audit(tx, "PayoutCycleSetting", cycle, "CYCLE_SETTING_UPDATED", before ?? null, data, actor);
      return row;
    });
  }

  const listRules = () => db.vendorPayoutRule.findMany({ orderBy: { updatedAt: "desc" }, include: { vendor: { select: { id: true, storeName: true } } } });

  async function setRule(vendorId: string, input: any, actor: Actor) {
    const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) throw new PayoutError("Vendor not found", 404, "NOT_FOUND");
    const policy = await getPolicy();
    const i = input ?? {};
    // Validate the override by validating the policy it would produce.
    const merged = {
      ...policy,
      ...(i.cycle ? { cycle: i.cycle } : {}),
      ...(i.weekday !== undefined && i.weekday !== null ? { weekday: i.weekday } : {}),
      ...(Array.isArray(i.monthDays) && i.monthDays.length ? { monthDays: i.monthDays } : {}),
      ...(i.customIntervalDays ? { customIntervalDays: i.customIntervalDays } : {}),
      ...(i.anchorDate ? { anchorDate: i.anchorDate } : {}),
      ...(i.minThreshold !== undefined && i.minThreshold !== null && i.minThreshold !== "" ? { minThreshold: i.minThreshold } : {}),
      ...(i.settlementDelayDays !== undefined && i.settlementDelayDays !== null ? { settlementDelayDays: i.settlementDelayDays } : {}),
    };
    const v = validatePayoutPolicy(merged);
    if (!v.ok) throw new PayoutError(v.message, 400, "VALIDATION");
    const data = {
      cycle: i.cycle || null,
      weekday: i.weekday ?? null,
      monthDays: Array.isArray(i.monthDays) && i.monthDays.length ? v.value.monthDays : [],
      customIntervalDays: i.customIntervalDays || null,
      anchorDate: i.anchorDate ? new Date(`${i.anchorDate}T00:00:00Z`) : null,
      minThreshold: i.minThreshold === undefined || i.minThreshold === null || i.minThreshold === "" ? null : v.value.minThreshold,
      settlementDelayDays: i.settlementDelayDays ?? null,
      requireApproval: typeof i.requireApproval === "boolean" ? i.requireApproval : null,
      note: typeof i.note === "string" ? i.note.trim().slice(0, 500) || null : null,
      updatedById: actor.userId,
    };
    return txDb.$transaction(async (tx: PayoutDb) => {
      const before = await tx.vendorPayoutRule.findUnique({ where: { vendorId } });
      const row = await tx.vendorPayoutRule.upsert({ where: { vendorId }, update: data, create: { vendorId, ...data } });
      await audit(tx, "VendorPayoutRule", vendorId, "RULE_SET", before, data, actor);
      return row;
    });
  }

  /** Hold (optionally until a date), release, pause, resume. Holds never touch balances. */
  async function setVendorState(vendorId: string, action: "hold" | "release" | "pause" | "resume", input: any, actor: Actor) {
    const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) throw new PayoutError("Vendor not found", 404, "NOT_FOUND");
    let data: Record<string, unknown>;
    if (action === "hold") {
      const reason = reasonOf(input?.reason);
      const until = input?.until ? dateOf(input.until, "Hold until") : new Date("9999-12-31T00:00:00Z");
      if (until <= clock()) throw new PayoutError("The hold must end in the future", 400, "VALIDATION");
      data = { holdUntil: until, holdReason: reason };
    } else if (action === "release") data = { holdUntil: null, holdReason: null };
    else if (action === "pause") data = { paused: true, holdReason: reasonOf(input?.reason) };
    else if (action === "resume") data = { paused: false };
    else throw new PayoutError("Unknown action", 400, "VALIDATION");
    return txDb.$transaction(async (tx: PayoutDb) => {
      const before = await tx.vendorPayoutRule.findUnique({ where: { vendorId } });
      const row = await tx.vendorPayoutRule.upsert({ where: { vendorId }, update: { ...data, updatedById: actor.userId }, create: { vendorId, ...data, updatedById: actor.userId } });
      await audit(tx, "VendorPayoutRule", vendorId, `VENDOR_${action.toUpperCase()}`, before ? { paused: before.paused, holdUntil: before.holdUntil, holdReason: before.holdReason } : null, data, actor);
      return row;
    });
  }

  // ─── eligibility ─────────────────────────────────────────────────────────

  async function ruleFor(client: PayoutDb, vendorId: string, policy?: PayoutPolicy, ruleRow?: any): Promise<EffectiveRule> {
    const p = policy ?? (await getPolicyFor(client));
    const row = ruleRow !== undefined ? ruleRow : await client.vendorPayoutRule.findUnique({ where: { vendorId } });
    const cycle = ((row?.cycle ?? p.cycle) || p.cycle) as PayoutCycleKind;
    const setting = await client.payoutCycleSetting.findUnique({ where: { cycle } });
    return effectiveRule(applyCycleSetting(p, setting, cycle), row);
  }

  async function getPolicyFor(client: PayoutDb): Promise<PayoutPolicy> {
    const row = await client.platformSettings.findUnique({ where: { key: PAYOUT_SETTING_KEY } });
    return parsePayoutPolicy(row?.value);
  }

  async function recentNet(client: PayoutDb, vendorId: string, since: Date) {
    const account = await client.chartOfAccount.findFirst({ where: { entityType: "VENDOR", entityId: vendorId, name: "Receivable from Platform" }, select: { id: true } });
    if (!account) return dec(0);
    const agg = await client.ledgerEntry.aggregate({ where: { accountId: account.id, entryDate: { gte: since } }, _sum: { debitAmount: true, creditAmount: true } });
    return dec(agg._sum?.debitAmount).minus(dec(agg._sum?.creditAmount));
  }

  async function openItemsTotal(client: PayoutDb, vendorId: string, excludeItemId?: string) {
    const agg = await client.payoutBatchItem.aggregate({ where: { vendorId, status: { in: OPEN_ITEM }, ...(excludeItemId ? { id: { not: excludeItemId } } : {}) }, _sum: { amount: true } });
    return dec(agg._sum?.amount);
  }

  async function eligibilityWith(client: PayoutDb, vendorId: string, opts: { policy?: PayoutPolicy; excludeItemId?: string; now?: Date } = {}) {
    const now = opts.now ?? clock();
    const rule = await ruleFor(client, vendorId, opts.policy);
    const [payable, pending, open, account] = await Promise.all([
      client.vendorPayable.findUnique({ where: { vendorId } }),
      recentNet(client, vendorId, holdWindowStart(rule, now)),
      openItemsTotal(client, vendorId, opts.excludeItemId),
      resolvePayoutAccount(client, vendorId, now),
    ]);
    const e = computeEligibility({ balance: dec(payable?.balance), recentNet: pending, openItems: open, rule, now, hasVerifiedAccount: Boolean(account) });
    return { vendorId, rule, eligibility: e, nextPayoutDate: nextPayoutDate(rule, now).toISOString(), totalPaid: dec(payable?.totalPaid).toFixed(2), lastPayoutAt: payable?.lastPayoutAt ?? null, account };
  }

  const eligibilityFor = (vendorId: string, opts: { policy?: PayoutPolicy; excludeItemId?: string; now?: Date } = {}) => eligibilityWith(db, vendorId, opts);

  /** Every vendor with a positive ledger balance, with what is payable now. */
  async function preview(q: { onlyDue?: boolean; date?: string; cycle?: string; search?: string } = {}) {
    const now = clock();
    const day = q.date ? dateOf(q.date, "Date") : now;
    const policy = await getPolicy();
    const payables = await db.vendorPayable.findMany({
      where: { balance: { gt: 0 } },
      select: { vendorId: true, balance: true, totalPaid: true, lastPayoutAt: true },
      take: 5000,
    });
    const ids = payables.map((p: any) => p.vendorId);
    if (!ids.length) {
      return {
        date: day.toISOString(),
        policy,
        totals: { vendors: 0, payableVendors: 0, balance: "0.00", available: "0.00", pendingInWindow: "0.00", inOpenBatches: "0.00", payableNow: "0.00" },
        rows: [],
      };
    }

    // Batched once per request: per-vendor resolution (rule, payable, account,
    // ledger window, open items) used to cost five round trips per vendor.
    const [vendors, rules, accounts, openGroups, cycleRows, ledgerAccounts] = await Promise.all([
      db.vendor.findMany({ where: { id: { in: ids } }, select: { id: true, storeName: true } }),
      db.vendorPayoutRule.findMany({ where: { vendorId: { in: ids } } }),
      db.vendorPaymentAccount.findMany({ where: { vendorId: { in: ids }, isPayoutDefault: true, isActive: true, payoutStatus: "VERIFIED" }, orderBy: { updatedAt: "desc" } }),
      db.payoutBatchItem.groupBy({ by: ["vendorId"], where: { vendorId: { in: ids }, status: { in: OPEN_ITEM } }, _sum: { amount: true } }),
      db.payoutCycleSetting.findMany(),
      db.chartOfAccount.findMany({
        where: { entityType: "VENDOR", entityId: { in: ids }, name: "Receivable from Platform" },
        select: { id: true, entityId: true },
      }),
    ]);
    const names = new Map(vendors.map((v: any) => [v.id, v.storeName]));
    const ruleByVendor = new Map<string, any>(rules.map((r: any) => [r.vendorId, r]));
    const cycleByCycle = new Map<string, any>(cycleRows.map((r: any) => [r.cycle, r]));
    const accountByVendor = new Map<string, VendorAccountRow>();
    for (const acc of accounts as VendorAccountRow[]) {
      if (accountByVendor.has(acc.vendorId)) continue;
      if (accountUsable(acc, now)) accountByVendor.set(acc.vendorId, acc);
    }
    const openByVendor = new Map<string, Decimal>(openGroups.map((g: any) => [g.vendorId, dec(g._sum?.amount)]));
    const receivableByVendor = new Map<string, string>();
    for (const account of ledgerAccounts) if (!receivableByVendor.has(account.entityId)) receivableByVendor.set(account.entityId, account.id);

    // Vendors usually share a hold window, so the ledger window is grouped by
    // its start date — normally one aggregate for the whole page.
    const ruleByVendorEffective = new Map<string, EffectiveRule>();
    const sinceGroups = new Map<number, { since: Date; accountIds: string[] }>();
    for (const vendorId of ids) {
      const row = ruleByVendor.get(vendorId) ?? null;
      const cycle = ((row?.cycle ?? policy.cycle) || policy.cycle) as PayoutCycleKind;
      const rule = effectiveRule(applyCycleSetting(policy, cycleByCycle.get(cycle), cycle), row);
      ruleByVendorEffective.set(vendorId, rule);
      const accountId = receivableByVendor.get(vendorId);
      if (!accountId) continue;
      const since = holdWindowStart(rule, now).getTime();
      const group = sinceGroups.get(since) ?? { since: new Date(since), accountIds: [] };
      group.accountIds.push(accountId);
      sinceGroups.set(since, group);
    }
    const pendingByAccount = new Map<string, Decimal>();
    await Promise.all(
      [...sinceGroups.values()].map(async (group) => {
        const sums = await db.ledgerEntry.groupBy({
          by: ["accountId"],
          where: { accountId: { in: group.accountIds }, entryDate: { gte: group.since } },
          _sum: { debitAmount: true, creditAmount: true },
        });
        for (const row of sums) pendingByAccount.set(row.accountId, dec(row._sum?.debitAmount).minus(dec(row._sum?.creditAmount)));
      }),
    );

    const search = cleanText(q.search, 80).toLowerCase();
    const rows: any[] = [];
    for (const p of payables) {
      const rule = ruleByVendorEffective.get(p.vendorId)!;
      if (q.cycle && rule.cycle !== q.cycle.toUpperCase()) continue;
      const storeName = String(names.get(p.vendorId) ?? "—");
      if (search && !storeName.toLowerCase().includes(search)) continue;
      const receivableId = receivableByVendor.get(p.vendorId);
      const account = accountByVendor.get(p.vendorId) ?? null;
      const eligibility = computeEligibility({
        balance: dec(p.balance),
        recentNet: receivableId ? (pendingByAccount.get(receivableId) ?? dec(0)) : dec(0),
        openItems: openByVendor.get(p.vendorId) ?? dec(0),
        rule,
        now,
        hasVerifiedAccount: Boolean(account),
      });
      const due = isPayoutDay(rule, day);
      if (q.onlyDue && !due) continue;
      rows.push({
        vendorId: p.vendorId,
        rule,
        eligibility,
        nextPayoutDate: nextPayoutDate(rule, now).toISOString(),
        totalPaid: dec(p.totalPaid).toFixed(2),
        lastPayoutAt: p.lastPayoutAt ?? null,
        account: account ? { id: account.id, method: account.type, providerName: account.mobileProvider ?? null, holder: accountHolder(account), maskedNumber: maskAccountNumber(rawAccountNumber(account)) } : null,
        storeName,
        dueOnDate: due,
      });
    }
    const sum = (k: "available" | "pendingInWindow" | "balance" | "inOpenBatches") => rows.reduce((s, r) => s.plus(r.eligibility[k]), dec(0)).toFixed(2);
    return {
      date: day.toISOString(),
      policy,
      totals: { vendors: rows.length, payableVendors: rows.filter((r) => r.eligibility.payable).length, balance: sum("balance"), available: sum("available"), pendingInWindow: sum("pendingInWindow"), inOpenBatches: sum("inOpenBatches"), payableNow: rows.reduce((s, r) => s.plus(r.eligibility.amount), dec(0)).toFixed(2) },
      rows,
    };
  }

  // ─── payout accounts (vendor side + admin verification) ─────────────────

  function mapAccount(acc: any) {
    return {
      id: acc.id,
      type: acc.type,
      label: acc.label ?? null,
      holder: accountHolder(acc),
      maskedNumber: maskAccountNumber(rawAccountNumber(acc)),
      providerName: acc.mobileProvider ?? null,
      bankBranchId: acc.bankBranchId ?? null,
      walletKind: acc.walletKind ?? null,
      status: acc.payoutStatus,
      isActive: acc.isActive !== false,
      isPayoutDefault: Boolean(acc.isPayoutDefault),
      verifiedAt: acc.verifiedAt ?? null,
      verificationSource: acc.verificationSource ?? null,
      grandfatheredUntil: acc.grandfatheredUntil ?? null,
      disabledReason: acc.disabledReason ?? null,
      usable: accountUsable(acc, clock()),
    };
  }

  const listAccounts = async (vendorId: string) => (await db.vendorPaymentAccount.findMany({ where: { vendorId }, orderBy: [{ isPayoutDefault: "desc" }, { updatedAt: "desc" }] })).map(mapAccount);

  /** Admin verification queue. Never searches account numbers (not indexed, sensitive). */
  async function listAllAccounts(q: { status?: string | string[]; active?: boolean; page?: number; pageSize?: number } = {}) {
    const statuses = asArray(q.status);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
    const page = Math.max(1, q.page ?? 1);
    const where: any = {
      ...(statuses?.length ? { payoutStatus: { in: statuses.map((s) => s.toUpperCase()) } } : {}),
      ...(typeof q.active === "boolean" ? { isActive: q.active } : {}),
    };
    const [rows, total] = await Promise.all([
      db.vendorPaymentAccount.findMany({ where, orderBy: [{ payoutStatus: "asc" }, { updatedAt: "desc" }], skip: (page - 1) * pageSize, take: pageSize, include: { vendor: { select: { storeName: true } } } }),
      db.vendorPaymentAccount.count({ where }),
    ]);
    return { rows: (rows as any[]).map((a) => ({ ...mapAccount(a), vendorId: a.vendorId, storeName: a.vendor?.storeName ?? null })), total, page, pageSize };
  }

  async function accountOf(vendorId: string | null, accountId: string) {
    const acc = await db.vendorPaymentAccount.findUnique({ where: { id: accountId } });
    if (!acc) throw new PayoutError("Payout account not found", 404, "NOT_FOUND");
    if (vendorId && acc.vendorId !== vendorId) throw new PayoutError("Payout account not found", 404, "NOT_FOUND");
    return acc;
  }

  async function createAccount(vendorId: string, input: unknown, actor: Actor) {
    const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) throw new PayoutError("Vendor not found", 404, "NOT_FOUND");
    const v = validateAccountInput(input);
    if (!v.ok) throw new PayoutError(v.message, 400, "VALIDATION");
    const a = v.value;
    const duplicate = await db.vendorPaymentAccount.findFirst({
      where: { vendorId, ...(a.type === "BANK" ? { bankBranchId: a.bankBranchId ?? null, accountNumber: a.accountNumber ?? null } : { mobileProvider: a.mobileProvider ?? null, walletNumber: a.walletNumber ?? null }) },
      select: { id: true },
    });
    if (duplicate) throw new PayoutError("This account is already saved", 409, "DUPLICATE_ACCOUNT");
    return txDb.$transaction(async (tx: PayoutDb) => {
      const row = await tx.vendorPaymentAccount.create({
        data: {
          vendorId,
          type: a.type,
          bankBranchId: a.type === "BANK" ? a.bankBranchId ?? null : null,
          accountName: a.type === "BANK" ? a.accountName ?? null : null,
          accountNumber: a.type === "BANK" ? a.accountNumber ?? null : null,
          mobileProvider: a.type === "MOBILE_BANKING" ? a.mobileProvider ?? null : null,
          walletNumber: a.type === "MOBILE_BANKING" ? a.walletNumber ?? null : null,
          walletKind: a.type === "MOBILE_BANKING" ? a.walletKind ?? null : null,
          label: a.label ?? null,
          isDefault: false,
          isActive: true,
          isPayoutDefault: false,
          payoutStatus: "PENDING_VERIFICATION",
        },
        include: { vendor: { select: { id: true, storeName: true } } },
      });
      await audit(tx, "VendorPaymentAccount", row.id, "ACCOUNT_CREATED", null, { vendorId, type: a.type, masked: maskAccountNumber(a.type === "BANK" ? a.accountNumber : a.walletNumber) }, actor);
      return mapAccount(row);
    });
  }

  async function updateAccount(vendorId: string | null, accountId: string, input: any, actor: Actor) {
    const acc = await accountOf(vendorId, accountId);
    // Label-only edit: no identity fields were sent.
    if (!input?.type) {
      const label = cleanText(input?.label, 80) || null;
      const updated = await txDb.$transaction(async (tx: PayoutDb) => {
        const row = await tx.vendorPaymentAccount.update({ where: { id: accountId }, data: { label } });
        await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_UPDATED", { label: acc.label }, { label }, actor);
        return row;
      });
      return mapAccount(updated);
    }
    const v = validateAccountInput(input);
    if (!v.ok) throw new PayoutError(v.message, 400, "VALIDATION");
    const a = v.value;
    const changed = changedIdentityFields(acc, a);
    if (changed.length && acc.payoutStatus === "VERIFIED") {
      throw new PayoutError("A verified payout account cannot be edited in place. Add a new account and get it verified.", 409, "VERIFIED_IMMUTABLE");
    }
    const identity = {
      type: a.type,
      bankBranchId: a.type === "BANK" ? a.bankBranchId ?? null : null,
      accountName: a.type === "BANK" ? a.accountName ?? null : null,
      accountNumber: a.type === "BANK" ? a.accountNumber ?? null : null,
      mobileProvider: a.type === "MOBILE_BANKING" ? a.mobileProvider ?? null : null,
      walletNumber: a.type === "MOBILE_BANKING" ? a.walletNumber ?? null : null,
      walletKind: a.type === "MOBILE_BANKING" ? a.walletKind ?? null : null,
    };
    const data = {
      ...identity,
      label: a.label ?? null,
      ...(changed.length ? { payoutStatus: "PENDING_VERIFICATION", verifiedAt: null, verifiedBy: null, verificationSource: null, verificationNote: null, isPayoutDefault: false } : {}),
    };
    const duplicate = await db.vendorPaymentAccount.findFirst({
      where: { vendorId: acc.vendorId, id: { not: accountId }, ...(a.type === "BANK" ? { bankBranchId: identity.bankBranchId, accountNumber: identity.accountNumber } : { mobileProvider: identity.mobileProvider, walletNumber: identity.walletNumber }) },
      select: { id: true },
    });
    if (duplicate) throw new PayoutError("This account is already saved", 409, "DUPLICATE_ACCOUNT");
    const updated = await txDb.$transaction(async (tx: PayoutDb) => {
      const row = await tx.vendorPaymentAccount.update({ where: { id: accountId }, data });
      await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_UPDATED", { status: acc.payoutStatus, changed }, { status: row.payoutStatus, changed }, actor);
      return row;
    });
    return mapAccount(updated);
  }

  async function makeAccountDefault(vendorId: string | null, accountId: string, actor: Actor) {
    const acc = await accountOf(vendorId, accountId);
    if (acc.payoutStatus !== "VERIFIED") throw new PayoutError("Only a verified account can be the payout account", 409, "ACCOUNT_UNVERIFIED");
    if (!accountUsable(acc, clock())) throw new PayoutError("This account is no longer usable for payouts", 409, "ACCOUNT_UNUSABLE");
    return txDb.$transaction(async (tx: PayoutDb) => {
      await tx.vendorPaymentAccount.updateMany({ where: { vendorId: acc.vendorId, isPayoutDefault: true, id: { not: accountId } }, data: { isPayoutDefault: false } });
      const row = await tx.vendorPaymentAccount.update({ where: { id: accountId }, data: { isPayoutDefault: true } });
      await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_DEFAULT_SET", null, { vendorId: acc.vendorId }, actor);
      return mapAccount(row);
    });
  }

  async function verifyAccount(accountId: string, input: any, actor: Actor) {
    const acc = await db.vendorPaymentAccount.findUnique({ where: { id: accountId } });
    if (!acc) throw new PayoutError("Payout account not found", 404, "NOT_FOUND");
    if (acc.type === "CARD") throw new PayoutError("Card payouts are not enabled", 400, "VALIDATION");
    if (acc.payoutStatus === "VERIFIED") throw new PayoutError("This account is already verified", 409, "INVALID_STATE");
    if (acc.payoutStatus === "DISABLED" || acc.isActive === false) throw new PayoutError("A disabled account cannot be verified", 409, "INVALID_STATE");
    if (!rawAccountNumber(acc)) throw new PayoutError("The account has no number to verify", 400, "VALIDATION");
    const note = cleanText(input?.note, 300) || null;
    return txDb.$transaction(async (tx: PayoutDb) => {
      const otherDefault = await tx.vendorPaymentAccount.findFirst({ where: { vendorId: acc.vendorId, isPayoutDefault: true, id: { not: accountId } }, select: { id: true } });
      const row = await tx.vendorPaymentAccount.update({
        where: { id: accountId },
        data: { payoutStatus: "VERIFIED", verifiedAt: clock(), verifiedBy: actor.userId, verificationSource: "MANUAL_ADMIN", verificationNote: note, ...(otherDefault ? {} : { isPayoutDefault: true }) },
      });
      await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_VERIFIED", { status: acc.payoutStatus }, { status: "VERIFIED", note, isPayoutDefault: !otherDefault }, actor);
      return mapAccount(row);
    });
  }

  async function rejectAccount(accountId: string, reasonRaw: unknown, actor: Actor) {
    const reason = reasonOf(reasonRaw);
    const acc = await db.vendorPaymentAccount.findUnique({ where: { id: accountId } });
    if (!acc) throw new PayoutError("Payout account not found", 404, "NOT_FOUND");
    if (acc.payoutStatus === "VERIFIED") throw new PayoutError("A verified account cannot be rejected; disable it instead", 409, "INVALID_STATE");
    return txDb.$transaction(async (tx: PayoutDb) => {
      const row = await tx.vendorPaymentAccount.update({ where: { id: accountId }, data: { payoutStatus: "REJECTED", verificationNote: reason, isPayoutDefault: false } });
      await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_REJECTED", { status: acc.payoutStatus }, { status: "REJECTED", reason }, actor);
      return mapAccount(row);
    });
  }

  async function disableAccount(vendorId: string | null, accountId: string, reasonRaw: unknown, actor: Actor) {
    const reason = reasonOf(reasonRaw);
    const acc = await accountOf(vendorId, accountId);
    return txDb.$transaction(async (tx: PayoutDb) => {
      const row = await tx.vendorPaymentAccount.update({ where: { id: accountId }, data: { isActive: false, isPayoutDefault: false, payoutStatus: "DISABLED", disabledReason: reason } });
      await audit(tx, "VendorPaymentAccount", accountId, "ACCOUNT_DISABLED", { status: acc.payoutStatus, isActive: acc.isActive }, { status: "DISABLED", reason }, actor);
      return mapAccount(row);
    });
  }

  // ─── batches ─────────────────────────────────────────────────────────────

  async function nextBatchNumber(day: Date, client: PayoutDb = db) {
    const prefix = batchNumberFor(day, 0).slice(0, -3);
    const count = await client.payoutBatch.count({ where: { batchNumber: { startsWith: prefix } } });
    return batchNumberFor(day, count + 1);
  }

  interface BatchMeta {
    system?: boolean;
    cycle?: PayoutCycleKind;
    periodKey?: string;
    submit?: boolean;
  }

  /**
   * Draft a batch for vendors that are payable now. By default only vendors
   * whose schedule falls on `scheduledFor`; an admin can pick vendors or
   * include those not due. Nothing is paid here. A system batch is submitted
   * straight to PENDING_APPROVAL and is idempotent per (cycle, periodKey).
   */
  async function createBatch(input: any, actor: Actor | null, meta: BatchMeta = {}) {
    const scheduledFor = input?.scheduledFor ? dateOf(input.scheduledFor, "Payout date") : clock();
    const policy = await getPolicy();
    if (policy.holdAll) throw new PayoutError("Payouts are on a platform-wide hold (Payout settings)", 409, "PLATFORM_HOLD");
    const pick: string[] | null = Array.isArray(input?.vendorIds) && input.vendorIds.length ? input.vendorIds.map(String) : null;
    const cycleFilter = String(input?.cycle ?? meta.cycle ?? "").toUpperCase() || null;
    const pv = await preview({ onlyDue: !pick && !input?.includeNotDue, date: scheduledFor.toISOString() });
    const chosen = pv.rows.filter((r) => r.eligibility.payable && (!pick || pick.includes(r.vendorId)) && (!cycleFilter || r.rule.cycle === cycleFilter));
    if (!chosen.length) throw new PayoutError("No vendor has a payable balance for this batch", 422, "NOTHING_TO_PAY");
    const cycles = [...new Set(chosen.map((r) => r.rule.cycle))];
    const cycle = (cycleFilter ?? (cycles.length === 1 ? cycles[0] : null)) as PayoutCycleKind | null;
    const periodKey = meta.periodKey ?? (cycle ? periodKeyFor(cycle, scheduledFor) : null);
    const total = chosen.reduce((s, r) => s.plus(r.eligibility.amount), dec(0));
    const status = meta.submit ? "PENDING_APPROVAL" : "DRAFT";
    for (let attempt = 0; attempt < 3; attempt++) {
      const batchNumber = await nextBatchNumber(scheduledFor);
      try {
        return await txDb.$transaction(async (tx: PayoutDb) => {
          const createdById = meta.system ? await systemActorId(tx) : actor?.userId ?? null;
          const batch = await tx.payoutBatch.create({
            data: {
              batchNumber,
              scheduledFor,
              status,
              totalAmount: total.toFixed(2),
              vendorCount: chosen.length,
              createdById,
              cycle: cycle as any,
              periodKey,
              systemCreated: Boolean(meta.system),
              note: typeof input?.note === "string" ? input.note.slice(0, 500) : null,
            },
          });
          for (const r of chosen) {
            // Re-check inside the transaction: the vendor must not already be in an open item.
            const open = await tx.payoutBatchItem.count({ where: { vendorId: r.vendorId, status: { in: OPEN_ITEM } } });
            if (open) throw new PayoutError(`${r.storeName} is already in an open payout batch`, 409, "ALREADY_IN_BATCH");
            // Resolve inside the transaction: preview only carries a masked summary.
            const acc = await resolvePayoutAccount(tx, r.vendorId, scheduledFor);
            const snapshot = acc ? accountSnapshot(acc, clock()) : null;
            await tx.payoutBatchItem.create({
              data: {
                batchId: batch.id,
                vendorId: r.vendorId,
                amount: r.eligibility.amount,
                status: "PENDING",
                calculation: { ...r.eligibility, rule: { cycle: r.rule.cycle, minThreshold: r.rule.minThreshold, settlementDelayDays: r.rule.settlementDelayDays, refundWindowDays: r.rule.refundWindowDays }, computedAt: clock().toISOString() },
                ...(snapshot
                  ? {
                      paymentAccountId: snapshot.paymentAccountId,
                      paymentMethod: snapshot.paymentMethod,
                      paymentProviderName: snapshot.paymentProviderName,
                      accountHolderNameSnapshot: snapshot.accountHolderNameSnapshot,
                      maskedNumberSnapshot: snapshot.maskedNumberSnapshot,
                      accountSnapshotHash: snapshot.accountSnapshotHash,
                      accountSnapshotAt: new Date(snapshot.accountSnapshotAt),
                    }
                  : {}),
              },
            });
          }
          await audit(tx, "PayoutBatch", batch.id, "BATCH_CREATED", null, { batchNumber, scheduledFor: scheduledFor.toISOString(), total: total.toFixed(2), vendors: chosen.length, cycle, periodKey, auto: !actor, system: Boolean(meta.system) }, actor);
          if (meta.submit) await audit(tx, "PayoutBatch", batch.id, "BATCH_SUBMITTED", { status: "DRAFT" }, { status: "PENDING_APPROVAL" }, actor);
          return batch;
        });
      } catch (e) {
        if ((e as { code?: string })?.code === "P2002" && attempt < 2) continue; // batch number or period-key race
        throw e;
      }
    }
    throw new PayoutError("Could not allocate a batch number", 409, "CONFLICT");
  }

  async function getBatch(id: string) {
    const b = await db.payoutBatch.findUnique({ where: { id }, include: { items: { include: { vendor: { select: { id: true, storeName: true } }, batch: { select: { id: true, batchNumber: true, status: true, scheduledFor: true } } }, orderBy: { amount: "desc" } } } });
    if (!b) throw new PayoutError("Payout batch not found", 404, "NOT_FOUND");
    const itemIds = (b.items ?? []).map((i: any) => i.id);
    const proofs = itemIds.length ? await db.payoutItemProof.findMany({ where: { itemId: { in: itemIds } }, orderBy: { uploadedAt: "desc" } }) : [];
    const byItem = new Map<string, any[]>();
    for (const p of proofs) {
      const list = byItem.get(p.itemId) ?? [];
      list.push(mapProof(p));
      byItem.set(p.itemId, list);
    }
    return { ...b, items: (b.items ?? []).map((i: any) => ({ ...i, amount: dec(i.amount).toFixed(2), proofs: byItem.get(i.id) ?? [] })) };
  }

  /**
   * Refresh the account snapshot for every live item while the batch is still
   * editable, and (optionally) hold items whose vendor no longer has a usable
   * account. Returns the changed/held item ids for the caller's audit row.
   */
  async function refreshSnapshots(tx: PayoutDb, batch: any, now: Date, opts: { holdUnusable: boolean }) {
    const items = await tx.payoutBatchItem.findMany({ where: { batchId: batch.id } });
    const refreshed: { itemId: string; vendorId: string }[] = [];
    const held: { itemId: string; vendorId: string; reason: string }[] = [];
    for (const item of items as any[]) {
      if (!["PENDING", "APPROVED"].includes(item.status)) continue;
      const acc = await resolvePayoutAccount(tx, item.vendorId, now);
      if (!acc) {
        held.push({ itemId: item.id, vendorId: item.vendorId, reason: "No verified payout account" });
        if (opts.holdUnusable) {
          await tx.payoutBatchItem.updateMany({ where: { id: item.id, status: { in: ["PENDING", "APPROVED"] } }, data: { status: "HELD", heldReason: "No verified payout account (NO_VERIFIED_ACCOUNT)" } });
          await openHold(tx, item, "No verified payout account (NO_VERIFIED_ACCOUNT)", null, "SYSTEM");
        }
        continue;
      }
      const snapshot = accountSnapshot(acc, now);
      if (snapshot.accountSnapshotHash === item.accountSnapshotHash) continue;
      await tx.payoutBatchItem.updateMany({
        where: { id: item.id, status: { in: ["PENDING", "APPROVED"] } },
        data: {
          paymentAccountId: snapshot.paymentAccountId,
          paymentMethod: snapshot.paymentMethod,
          paymentProviderName: snapshot.paymentProviderName,
          accountHolderNameSnapshot: snapshot.accountHolderNameSnapshot,
          maskedNumberSnapshot: snapshot.maskedNumberSnapshot,
          accountSnapshotHash: snapshot.accountSnapshotHash,
          accountSnapshotAt: new Date(snapshot.accountSnapshotAt),
        },
      });
      refreshed.push({ itemId: item.id, vendorId: item.vendorId });
    }
    return { refreshed, held };
  }

  async function openHold(tx: PayoutDb, item: any, reason: string, actor: Actor | null, source: "MANUAL" | "SYSTEM" = "MANUAL") {
    const existing = await tx.payoutHold.findFirst({ where: { itemId: item.id, status: "ACTIVE" }, select: { id: true } });
    if (existing) return existing;
    return tx.payoutHold.create({ data: { vendorId: item.vendorId, batchId: item.batchId, itemId: item.id, reason, heldBy: actor?.userId ?? null, status: "ACTIVE", source } });
  }

  async function closeHolds(tx: PayoutDb, where: { itemId?: string; batchId?: string }, actor: Actor, note: string, intoBatchId?: string | null) {
    await tx.payoutHold.updateMany({
      where: { ...where, status: "ACTIVE" },
      data: { status: "RELEASED", releasedBy: actor.userId, releasedAt: clock(), releaseNote: note, ...(intoBatchId !== undefined ? { releasedIntoBatchId: intoBatchId } : {}) },
    });
  }

  /** Public refresh used by the admin before approval. Editable batches only. */
  async function refreshAccountSnapshots(batchId: string, actor: Actor) {
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "batch", batchId);
      const batch = await tx.payoutBatch.findUnique({ where: { id: batchId } });
      if (!batch) throw new PayoutError("Payout batch not found", 404, "NOT_FOUND");
      if (!["DRAFT", "PENDING_APPROVAL"].includes(batch.status)) throw new PayoutError("The account snapshot is frozen once the batch is approved", 409, "INVALID_STATE");
      const out = await refreshSnapshots(tx, batch, clock(), { holdUnusable: true });
      await refreshBatch(tx, batchId);
      await audit(tx, "PayoutBatch", batchId, "ACCOUNT_SNAPSHOT_REFRESHED", null, { refreshed: out.refreshed, held: out.held }, actor);
      return out;
    });
  }

  async function submitBatch(id: string, actor: Actor) {
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "batch", id);
      const b = await tx.payoutBatch.findUnique({ where: { id } });
      if (!b) throw new PayoutError("Payout batch not found", 404, "NOT_FOUND");
      if (b.status !== "DRAFT") throw new PayoutError(`Only a draft batch can be submitted (this one is ${b.status.toLowerCase()})`, 409, "INVALID_STATE");
      const refreshed = await refreshSnapshots(tx, b, clock(), { holdUnusable: true });
      if (refreshed.refreshed.length) await audit(tx, "PayoutBatch", id, "ACCOUNT_SNAPSHOT_REFRESHED", null, refreshed, actor);
      const pending = await tx.payoutBatchItem.count({ where: { batchId: id, status: "PENDING" } });
      if (!pending) throw new PayoutError("This batch has no payable item to submit", 409, "NOTHING_TO_SUBMIT");
      const claimed = await tx.payoutBatch.updateMany({ where: { id, status: "DRAFT" }, data: { status: "PENDING_APPROVAL" } });
      if (claimed.count !== 1) throw new PayoutError("The batch changed at the same time. Reload and try again.", 409, "CONFLICT");
      await audit(tx, "PayoutBatch", id, "BATCH_SUBMITTED", { status: "DRAFT" }, { status: "PENDING_APPROVAL", items: pending }, actor);
      return tx.payoutBatch.findUnique({ where: { id } });
    });
  }

  async function refreshBatch(tx: PayoutDb, batchId: string) {
    const items = await tx.payoutBatchItem.findMany({ where: { batchId } });
    const active = items.filter((i: any) => i.status !== "CANCELLED" && i.status !== "HELD");
    const paid = active.filter((i: any) => i.status === "PAID").length;
    const failed = active.filter((i: any) => i.status === "FAILED" || i.status === "REVERSED").length;
    const b = await tx.payoutBatch.findUnique({ where: { id: batchId } });
    let status = b.status;
    if (b.status !== "CANCELLED" && b.status !== "DRAFT" && b.status !== "PENDING_APPROVAL") {
      if (active.length && paid === active.length) status = "PAID";
      else if (paid) status = "PARTIALLY_PAID";
      else if (active.length && failed === active.length) status = "FAILED";
      else if (b.status === "APPROVED" || b.status === "EXPORTED") status = b.status;
    }
    if (b.status !== "CANCELLED" && ["DRAFT", "PENDING_APPROVAL"].includes(b.status) && active.length === 0 && items.every((i: any) => i.status === "CANCELLED")) status = "CANCELLED";
    await tx.payoutBatch.update({ where: { id: batchId }, data: { status, vendorCount: active.length, totalAmount: active.reduce((s: Decimal, i: any) => s.plus(dec(i.amount)), dec(0)).toFixed(2) } });
  }

  /**
   * DRAFT / PENDING_APPROVAL → APPROVED. A different admin approves
   * (maker-checker); account snapshots are refreshed and audited first; items
   * whose vendor balance no longer covers them are put on hold (reported).
   */
  async function approveBatch(id: string, actor: Actor) {
    const policy = await getPolicy();
    if (policy.holdAll) throw new PayoutError("Payouts are on a platform-wide hold", 409, "PLATFORM_HOLD");
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "batch", id);
      const b = await tx.payoutBatch.findUnique({ where: { id } });
      if (!b) throw new PayoutError("Payout batch not found", 404, "NOT_FOUND");
      if (!["DRAFT", "PENDING_APPROVAL"].includes(b.status)) throw new PayoutError(`Only a draft or submitted batch can be approved (this one is ${b.status.toLowerCase()})`, 409, "INVALID_STATE");
      // Maker-checker: a different admin approves.
      if (b.createdById && b.createdById === actor.userId) throw new PayoutError("Maker-checker: a batch must be approved by a different admin than the one who created it", 409, "MAKER_CHECKER");
      const refreshed = await refreshSnapshots(tx, b, clock(), { holdUnusable: true });
      if (refreshed.refreshed.length) await audit(tx, "PayoutBatch", id, "ACCOUNT_SNAPSHOT_REFRESHED", null, refreshed, actor);
      const items = (await tx.payoutBatchItem.findMany({ where: { batchId: id } })) as any[];
      const held: { vendorId: string; reason: string }[] = [];
      const eligible: any[] = [];
      for (const item of items) {
        if (item.status !== "PENDING") continue;
        const r = await eligibilityWith(tx, item.vendorId, { policy, excludeItemId: item.id });
        let reason: string | null = null;
        const blocking = r.eligibility.reasons.filter((x) => x === "PAUSED" || x === "ON_HOLD" || x === "PLATFORM_HOLD");
        if (r.eligibility.reasons.includes("NO_VERIFIED_ACCOUNT")) reason = "No verified payout account";
        else if (blocking.length) reason = `Vendor ${blocking.join(", ").toLowerCase().replace(/_/g, " ")}`;
        else if (dec(r.eligibility.available).lessThan(dec(item.amount))) reason = `Balance now ৳${r.eligibility.available}, below ৳${dec(item.amount).toFixed(2)}`;
        if (reason) {
          await tx.payoutBatchItem.updateMany({ where: { id: item.id, status: "PENDING" }, data: { status: "HELD", heldReason: reason } });
          await openHold(tx, item, reason, null, "SYSTEM");
          held.push({ vendorId: item.vendorId, reason });
        } else eligible.push(item);
      }
      const hash = membershipHash(eligible.map((i) => ({ vendorId: i.vendorId, amount: dec(i.amount).toFixed(2), accountSnapshotHash: i.accountSnapshotHash })));
      const claimed = await tx.payoutBatch.updateMany({ where: { id, status: { in: ["DRAFT", "PENDING_APPROVAL"] } }, data: { status: "APPROVED", approvedById: actor.userId, approvedAt: clock(), approvedSnapshotHash: hash } });
      if (claimed.count !== 1) throw new PayoutError("The batch changed at the same time. Reload and try again.", 409, "CONFLICT");
      for (const item of eligible) await tx.payoutBatchItem.updateMany({ where: { id: item.id, status: "PENDING" }, data: { status: "APPROVED" } });
      await refreshBatch(tx, id);
      await audit(tx, "PayoutBatch", id, "BATCH_APPROVED", { status: b.status }, { status: "APPROVED", held, snapshotHash: hash }, actor);
      return { batch: await tx.payoutBatch.findUnique({ where: { id } }), held };
    });
  }

  async function cancelBatch(id: string, reasonRaw: unknown, actor: Actor) {
    const reason = reasonOf(reasonRaw);
    const b = await getBatch(id);
    if (b.items.some((i: any) => i.status === "PAID")) throw new PayoutError("A batch with paid items can't be cancelled; cancel the unpaid items instead", 409, "INVALID_STATE");
    if (["CANCELLED", "EXPORTED", "PARTIALLY_PAID", "FAILED", "PAID"].includes(b.status)) throw new PayoutError(`A ${b.status.toLowerCase()} batch can't be cancelled`, 409, "INVALID_STATE");
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "batch", id);
      await tx.payoutBatchItem.updateMany({ where: { batchId: id, status: { in: ["PENDING", "APPROVED", "HELD"] } }, data: { status: "CANCELLED", heldReason: reason } });
      await closeHolds(tx, { batchId: id }, actor, reason);
      const res = await tx.payoutBatch.updateMany({ where: { id, status: { in: ["DRAFT", "PENDING_APPROVAL", "APPROVED"] } }, data: { status: "CANCELLED" } });
      if (res.count !== 1) throw new PayoutError("The batch changed at the same time. Reload and try again.", 409, "CONFLICT");
      await audit(tx, "PayoutBatch", id, "BATCH_CANCELLED", { status: b.status }, { status: "CANCELLED", reason }, actor);
      return tx.payoutBatch.findUnique({ where: { id } });
    });
  }

  async function itemWithBatch(itemId: string) {
    const item = await db.payoutBatchItem.findUnique({ where: { id: itemId }, include: { batch: true } });
    if (!item) throw new PayoutError("Payout item not found", 404, "NOT_FOUND");
    return item;
  }

  /** Item detail with its proof list and transfer attempts. */
  async function getItem(itemId: string) {
    const item = await itemWithBatch(itemId);
    const [proofs, transactions] = await Promise.all([
      db.payoutItemProof.findMany({ where: { itemId }, orderBy: { uploadedAt: "desc" } }),
      db.payoutTransaction.findMany({ where: { itemId }, orderBy: { createdAt: "desc" } }),
    ]);
    return { ...item, amount: dec(item.amount).toFixed(2), proofs: (proofs as any[]).map(mapProof), transactions };
  }

  /** Money-movement attempts across items (Transactions screen). */
  async function listTransactions(q: { event?: string | string[]; vendorId?: string; batchId?: string; search?: string; from?: string; to?: string; page?: number; pageSize?: number } = {}) {
    const events = asArray(q.event);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
    const page = Math.max(1, q.page ?? 1);
    const where: any = {
      ...(events?.length ? { event: { in: events.map((e) => e.toUpperCase()) } } : {}),
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
      ...(q.batchId ? { batchId: q.batchId } : {}),
      ...(q.search ? { OR: [{ reference: { contains: q.search } }, { attemptId: { contains: q.search } }] } : {}),
    };
    if (q.from || q.to) where.createdAt = { ...(q.from ? { gte: dateOf(q.from, "From") } : {}), ...(q.to ? { lte: dateOf(q.to, "To") } : {}) };
    const [rows, total] = await Promise.all([
      db.payoutTransaction.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { item: { select: { id: true, status: true, reference: true, maskedNumberSnapshot: true } } } }),
      db.payoutTransaction.count({ where }),
    ]);
    return { rows, total, page, pageSize };
  }

  async function holdItem(itemId: string, reasonRaw: unknown, actor: Actor) {
    const reason = reasonOf(reasonRaw);
    const item = await itemWithBatch(itemId);
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "item", itemId);
      const res = await tx.payoutBatchItem.updateMany({ where: { id: itemId, status: { in: ["PENDING", "APPROVED"] } }, data: { status: "HELD", heldReason: reason } });
      if (res.count !== 1) throw new PayoutError(`A ${String(item.status).toLowerCase()} item can't be held`, 409, "INVALID_STATE");
      await openHold(tx, item, reason, actor, "MANUAL");
      await refreshBatch(tx, item.batchId);
      await audit(tx, "PayoutBatchItem", itemId, "ITEM_HELD", { status: item.status }, { status: "HELD", reason }, actor);
      return tx.payoutBatchItem.findUnique({ where: { id: itemId } });
    });
  }

  /**
   * Resume a held item into a DIFFERENT open, unapproved batch (brief §2.4), in
   * one transaction locking batch -> item -> vendor payable:
   *   old item -> CANCELLED with heldReason RELEASED_INTO:<batchNumber>
   *   active hold -> RELEASED with releasedIntoBatchId
   *   new item -> PENDING in the target batch with resumedFromItemId
   * When no target batch is supplied a fresh draft batch is created.
   */
  async function resumeItem(itemId: string, actor: Actor, input: { batchId?: string } = {}) {
    const old = await itemWithBatch(itemId);
    if (old.status !== "HELD") throw new PayoutError("Only a held item can be resumed", 409, "INVALID_STATE");
    const r = await eligibilityWith(db, old.vendorId, { excludeItemId: itemId });
    if (r.eligibility.reasons.includes("NO_VERIFIED_ACCOUNT")) throw new PayoutError("The vendor has no verified payout account", 409, "ACCOUNT_UNVERIFIED");
    if (!r.eligibility.payable) throw new PayoutError(`The vendor is not payable now (${r.eligibility.reasons.join(", ").toLowerCase()})`, 409, "NOT_PAYABLE");
    const available = dec(r.eligibility.available);
    const amount = dec(old.amount).lessThan(available) ? dec(old.amount) : available;
    if (!amount.greaterThan(0)) throw new PayoutError("Nothing is payable for this vendor", 409, "NOT_PAYABLE");
    const now = clock();
    return txDb.$transaction(async (tx: PayoutDb) => {
      let target = null as any;
      if (input.batchId) {
        target = await tx.payoutBatch.findUnique({ where: { id: input.batchId } });
        if (!target) throw new PayoutError("Target batch not found", 404, "NOT_FOUND");
        if (target.id === old.batchId) throw new PayoutError("Resume into a different batch than the one the item is held in", 409, "SAME_BATCH");
        if (!["DRAFT", "PENDING_APPROVAL"].includes(target.status)) throw new PayoutError("The target batch is not open for changes", 409, "TARGET_CLOSED");
      }
      await lock(tx, "batch", target?.id ?? old.batchId);
      await lock(tx, "item", itemId);
      await lock(tx, "payable", old.vendorId);
      const current = await tx.payoutBatchItem.findUnique({ where: { id: itemId } });
      if (!current || current.status !== "HELD") throw new PayoutError("The item changed at the same time. Reload and try again.", 409, "CONFLICT");
      const payable = await tx.vendorPayable.findUnique({ where: { vendorId: old.vendorId } });
      const open = await tx.payoutBatchItem.aggregate({ where: { vendorId: old.vendorId, status: { in: OPEN_ITEM }, id: { not: itemId } }, _sum: { amount: true } });
      if (dec(payable?.balance).lessThan(amount)) throw new PayoutError(`The vendor's balance (৳${dec(payable?.balance).toFixed(2)}) no longer covers this payout`, 409, "BALANCE_CHANGED");
      if (dec(open._sum?.amount).greaterThan(0)) throw new PayoutError("The vendor already has another open payout item", 409, "ALREADY_IN_BATCH");
      const acc = await resolvePayoutAccount(tx, old.vendorId, now);
      if (!acc) throw new PayoutError("The vendor has no verified payout account", 409, "ACCOUNT_UNVERIFIED");
      if (!target) {
        const rule = await ruleFor(tx, old.vendorId);
        const batchNumber = await nextBatchNumber(now, tx);
        target = await tx.payoutBatch.create({ data: { batchNumber, scheduledFor: now, status: "DRAFT", totalAmount: amount.toFixed(2), vendorCount: 1, createdById: actor.userId, cycle: rule.cycle as any, periodKey: periodKeyFor(rule.cycle, now) } });
        await audit(tx, "PayoutBatch", target.id, "BATCH_CREATED", null, { batchNumber, resumedFrom: itemId, total: amount.toFixed(2), vendors: 1 }, actor);
      } else {
        const duplicate = await tx.payoutBatchItem.findFirst({ where: { batchId: target.id, vendorId: old.vendorId }, select: { id: true } });
        if (duplicate) throw new PayoutError("The vendor is already in the target batch", 409, "ALREADY_IN_BATCH");
      }
      const snapshot = accountSnapshot(acc, now);
      // Old item leaves the one-open-item index before the new row is inserted.
      const cancelled = await tx.payoutBatchItem.updateMany({ where: { id: itemId, status: "HELD" }, data: { status: "CANCELLED", heldReason: `RELEASED_INTO:${target.batchNumber}` } });
      if (cancelled.count !== 1) throw new PayoutError("The item changed at the same time. Reload and try again.", 409, "CONFLICT");
      await closeHolds(tx, { itemId }, actor, "Released into another batch", target.id);
      const created = await tx.payoutBatchItem.create({
        data: {
          batchId: target.id,
          vendorId: old.vendorId,
          amount: amount.toFixed(2),
          status: "PENDING",
          resumedFromItemId: itemId,
          calculation: { ...r.eligibility, amount: amount.toFixed(2), rule: { cycle: r.rule.cycle, minThreshold: r.rule.minThreshold, settlementDelayDays: r.rule.settlementDelayDays, refundWindowDays: r.rule.refundWindowDays }, computedAt: now.toISOString() },
          paymentAccountId: snapshot.paymentAccountId,
          paymentMethod: snapshot.paymentMethod,
          paymentProviderName: snapshot.paymentProviderName,
          accountHolderNameSnapshot: snapshot.accountHolderNameSnapshot,
          maskedNumberSnapshot: snapshot.maskedNumberSnapshot,
          accountSnapshotHash: snapshot.accountSnapshotHash,
          accountSnapshotAt: new Date(snapshot.accountSnapshotAt),
        },
      });
      await refreshBatch(tx, old.batchId);
      if (target.id !== old.batchId) await refreshBatch(tx, target.id);
      await audit(tx, "PayoutBatchItem", itemId, "ITEM_RESUMED", { status: "HELD" }, { status: "CANCELLED", newItemId: created.id, targetBatchId: target.id, amount: amount.toFixed(2) }, actor);
      return { oldItem: await tx.payoutBatchItem.findUnique({ where: { id: itemId } }), newItem: created, targetBatchId: target.id };
    });
  }

  /** Backwards-compatible name used by the earlier UI; resume semantics. */
  const releaseItem = (itemId: string, actor: Actor, input: { batchId?: string } = {}) => resumeItem(itemId, actor, input);

  async function cancelItem(itemId: string, reasonRaw: unknown, actor: Actor) {
    const reason = reasonOf(reasonRaw);
    const item = await itemWithBatch(itemId);
    return txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "item", itemId);
      const res = await tx.payoutBatchItem.updateMany({ where: { id: itemId, status: { in: ["PENDING", "APPROVED", "HELD"] } }, data: { status: "CANCELLED", heldReason: reason } });
      if (res.count !== 1) throw new PayoutError(`A ${String(item.status).toLowerCase()} item can't be cancelled`, 409, "INVALID_STATE");
      await closeHolds(tx, { itemId }, actor, `Cancelled: ${reason}`);
      await refreshBatch(tx, item.batchId);
      await audit(tx, "PayoutBatchItem", itemId, "ITEM_CANCELLED", { status: item.status }, { status: "CANCELLED", reason }, actor);
      return tx.payoutBatchItem.findUnique({ where: { id: itemId } });
    });
  }

  // ─── proofs ─────────────────────────────────────────────────────────────

  function mapProof(p: any) {
    return {
      id: p.id,
      itemId: p.itemId,
      type: p.type,
      trxId: p.type === "TRX_ID" ? p.trxId ?? null : null,
      note: p.note ?? null,
      mimeType: p.mimeType ?? null,
      byteSize: p.byteSize ?? null,
      hasFile: Boolean(p.fileKey),
      uploadedBy: p.uploadedBy ?? null,
      uploadedAt: p.uploadedAt ?? null,
    };
  }

  const listProofs = async (itemId: string) => {
    await itemWithBatch(itemId);
    const rows = await db.payoutItemProof.findMany({ where: { itemId }, orderBy: { uploadedAt: "desc" } });
    return rows.map(mapProof);
  };

  async function proofFor(proofId: string) {
    const p = await db.payoutItemProof.findUnique({ where: { id: proofId } });
    if (!p) throw new PayoutError("Proof not found", 404, "NOT_FOUND");
    return p;
  }

  async function proofSignedUrl(proofId: string) {
    const p = await proofFor(proofId);
    if (!p.fileKey) throw new PayoutError("This proof has no file", 400, "VALIDATION");
    const expiresIn = 600;
    return { url: await signProof(p.fileKey, expiresIn), expiresIn };
  }

  async function addProof(itemId: string, input: any, actor: Actor) {
    const item = await itemWithBatch(itemId);
    if (item.status === "CANCELLED") throw new PayoutError("A cancelled item can't take proofs", 409, "INVALID_STATE");
    const type = String(input?.type ?? "").toUpperCase();
    if (!PROOF_TYPES.includes(type)) throw new PayoutError("Choose a proof type", 400, "VALIDATION");
    const note = cleanText(input?.note, 300) || null;
    const data: any = { itemId, type, note, uploadedBy: actor.userId };
    if (type === "TRX_ID") {
      const trxId = cleanText(input?.trxId, 120);
      if (trxId.length < 3) throw new PayoutError("Enter the transaction ID (3-120 characters)", 400, "VALIDATION");
      data.trxId = trxId;
    } else {
      const file: Buffer | undefined = Buffer.isBuffer(input?.file) ? input.file : undefined;
      if (!file || !file.length) throw new PayoutError("Attach a receipt image or PDF", 400, "VALIDATION");
      if (file.length > PROOF_MAX_BYTES) throw new PayoutError("Proofs must be 10 MB or smaller", 400, "VALIDATION");
      const mime = String(input?.mimeType ?? "").toLowerCase();
      if (type === "RECEIPT_PDF" && mime !== "application/pdf") throw new PayoutError("A PDF proof needs a PDF file", 400, "VALIDATION");
      if (type !== "RECEIPT_PDF" && !IMAGE_MIME.includes(mime)) throw new PayoutError("Upload a JPG, PNG or WebP image", 400, "VALIDATION");
      const up = await uploadProof({ itemId, vendorId: item.vendorId, file, mimeType: mime, filename: cleanText(input?.filename, 120) || "proof" });
      data.fileKey = up.key;
      data.fileHash = up.hash;
      data.mimeType = mime;
      data.byteSize = up.size;
    }
    try {
      const row = await txDb.$transaction(async (tx: PayoutDb) => {
        const created = await tx.payoutItemProof.create({ data });
        await audit(tx, "PayoutBatchItem", itemId, "PROOF_ADDED", null, { proofId: created.id, type }, actor);
        return created;
      });
      return mapProof(row);
    } catch (e) {
      if ((e as { code?: string })?.code === "P2002") throw new PayoutError("This file is already attached to the item", 409, "DUPLICATE_PROOF");
      throw e;
    }
  }

  // ─── payment, failure and reversal ──────────────────────────────────────

  function recordTransaction(tx: PayoutDb, item: any, input: { event: string; method: string; reference?: string | null; failureCode?: string | null; failureReason?: string | null; actor: Actor }) {
    return tx.payoutTransaction.create({
      data: {
        attemptId: `PAYOUT_TX:${item.id}`,
        itemId: item.id,
        batchId: item.batchId,
        vendorId: item.vendorId,
        amount: dec(item.amount).toFixed(2),
        method: input.method,
        reference: input.reference ?? null,
        event: input.event as any,
        source: "MANUAL",
        verificationLevel: "RECORDED_ONLY",
        failureCode: input.failureCode ?? null,
        failureReason: input.failureReason ?? null,
        actorUserId: input.actor.userId,
      },
    });
  }

  /**
   * Record that an APPROVED item was transferred (outside the system) and post
   * the ledger payout voucher. Requires the transfer reference, the trxId and
   * at least one receipt file — unless an explicit waiver with a reason was
   * given (permission payout:paid-without-proof, enforced by the route).
   * Safe to retry: the voucher is idempotent and the APPROVED → PAID claim
   * succeeds once.
   */
  async function markItemPaid(itemId: string, input: any, actor: Actor) {
    const reference = typeof input?.reference === "string" ? input.reference.trim() : "";
    if (reference.length < 3 || reference.length > 120) throw new PayoutError("Enter the transfer reference (3-120 characters)", 400, "VALIDATION");
    const method = typeof input?.method === "string" && input.method.trim() ? input.method.trim().slice(0, 40) : "BANK_TRANSFER";
    const paidAt = input?.paidAt ? dateOf(input.paidAt, "Paid on") : clock();
    if (paidAt.getTime() > clock().getTime() + 60_000) throw new PayoutError("The payment date can't be in the future", 400, "VALIDATION");
    const trxId = cleanText(input?.trxId, 120);
    const waiverReason = typeof input?.waiverReason === "string" ? input.waiverReason.trim() : "";
    const waiver = Boolean(waiverReason);
    if (waiver && waiverReason.length < 15) throw new PayoutError("A paid-without-proof reason must be at least 15 characters", 400, "VALIDATION");
    if (!waiver && trxId.length < 3) throw new PayoutError("Enter the transaction ID (trxId) of the transfer", 400, "VALIDATION");
    const item = await itemWithBatch(itemId);
    if (item.status === "PAID") return { item, duplicate: true };
    if (item.status !== "APPROVED") throw new PayoutError(`Only an approved item can be marked paid (this one is ${String(item.status).toLowerCase()})`, 409, "INVALID_STATE");
    if (["DRAFT", "PENDING_APPROVAL", "CANCELLED", "FAILED"].includes(item.batch.status)) throw new PayoutError("The batch must be approved first", 409, "INVALID_STATE");
    if (!waiver) {
      const files = await db.payoutItemProof.count({ where: { itemId, type: { in: FILE_PROOF } } });
      if (!files) throw new PayoutError("Attach at least one receipt image or PDF before marking paid", 400, "PROOF_REQUIRED");
    }
    const payable = await db.vendorPayable.findUnique({ where: { vendorId: item.vendorId } });
    if (dec(payable?.balance).lessThan(dec(item.amount))) throw new PayoutError(`The vendor's ledger balance (৳${dec(payable?.balance).toFixed(2)}) no longer covers this payout; hold or cancel it`, 409, "BALANCE_CHANGED");

    // Claim FIRST, post SECOND, in one transaction: the row lock plus the
    // guarded APPROVED → PAID update decide who wins before any ledger row is
    // written. A hold that wins the race therefore leaves no voucher behind
    // and needs no compensating reversal.
    try {
      return await txDb.$transaction(async (tx: PayoutDb) => {
        await lock(tx, "item", itemId);
        const claimed = await tx.payoutBatchItem.updateMany({
          where: { id: itemId, status: "APPROVED" },
          data: { status: "PAID", reference, method, paidAt, paidById: actor.userId, paidWithoutProof: waiver, paidWithoutProofReason: waiver ? waiverReason : null, paidWithoutProofById: waiver ? actor.userId : null },
        });
        if (claimed.count !== 1) {
          const current = await tx.payoutBatchItem.findUnique({ where: { id: itemId } });
          if (current?.status === "PAID") return { item: current, duplicate: true };
          throw new PayoutError("The item changed at the same time. Reload and try again.", 409, "CONFLICT");
        }
        const { voucherId, pendingApproval } = await postVoucher({ payoutItemId: item.id, vendorId: item.vendorId, amount: dec(item.amount), payoutDate: paidAt, createdBy: actor.userId, db: tx });
        // A voucher held for accounting approval hasn't moved the ledger yet:
        // roll the claim back and leave the item APPROVED.
        if (pendingApproval) throw new PayoutVoucherPending(voucherId);
        await tx.payoutBatchItem.update({ where: { id: itemId }, data: { voucherId } });
        if (!waiver) await tx.payoutItemProof.create({ data: { itemId, type: "TRX_ID", trxId, uploadedBy: actor.userId, note: "Recorded when marked paid" } });
        await recordTransaction(tx, item, { event: "CONFIRMED", method, reference, actor });
        // Payout counters only (balance itself moved with the voucher's ledger posting).
        const rule = await ruleFor(tx, item.vendorId);
        await tx.vendorPayable.update({ where: { vendorId: item.vendorId }, data: { totalPaid: { increment: dec(item.amount) }, totalPayouts: { increment: 1 }, lastPayoutAt: paidAt, nextPayoutDate: nextPayoutDate(rule, new Date(paidAt.getTime() + DAY)) } });
        await refreshBatch(tx, item.batchId);
        await audit(tx, "PayoutBatchItem", itemId, "ITEM_PAID", { status: "APPROVED" }, { status: "PAID", amount: dec(item.amount).toFixed(2), reference, method, trxId: waiver ? null : trxId, waived: waiver, paidAt: paidAt.toISOString(), voucherId }, actor);
        await recordNotification(tx, { data: { type: "SYSTEM", title: "Payout sent", message: `FinixMart sent your payout of ৳${dec(item.amount).toFixed(2)} (ref ${reference}).`, targetType: "VENDOR", targetId: item.vendorId, actionUrl: "/vendor-dashboard/payouts" } });
        return { item: await tx.payoutBatchItem.findUnique({ where: { id: itemId } }), duplicate: false };
      }, { timeout: 15_000 });
    } catch (e) {
      if (e instanceof PayoutVoucherPending) {
        // The claim is rolled back, so the item is still APPROVED. Re-create
        // the approval-held draft outside the transaction (same idempotency
        // key) so accounting has something to approve, then report the 409.
        await postVoucher({ payoutItemId: item.id, vendorId: item.vendorId, amount: dec(item.amount), payoutDate: paidAt, createdBy: actor.userId });
        throw new PayoutError("The payout voucher is waiting for accounting approval. Approve it in Accounting, then mark the item paid again.", 409, "VOUCHER_PENDING_APPROVAL");
      }
      const current = await db.payoutBatchItem.findUnique({ where: { id: itemId } });
      if (current?.status === "PAID") return { item: current, duplicate: true };
      // Last-resort net: `postVoucher` is an injection point. A custom poster
      // that ignores `db` commits its own transaction, so if a later step of
      // the claim transaction fails, a posted payout voucher would survive a
      // rolled-back claim. Verify that from the register — the default poster
      // leaves nothing to find — and neutralize only what actually escaped.
      const escaped = await db.voucher.findFirst({
        where: { idempotencyKey: { startsWith: `VENDOR_PAYOUT:${itemId}:` }, status: "POSTED" },
        select: { id: true },
      });
      if (escaped) {
        const compensation = await postReversal({
          payoutItemId: item.id,
          vendorId: item.vendorId,
          amount: dec(item.amount),
          reversalDate: clock(),
          reason: `Compensating reversal: item left APPROVED during payment (now ${String(current?.status ?? "missing").toLowerCase()}); the posted payout voucher must not stand`,
          createdBy: actor.userId,
        });
        await txDb.$transaction(async (tx: PayoutDb) => {
          await audit(tx, "PayoutBatchItem", itemId, "PAYOUT_VOUCHER_COMPENSATED", null, { itemStatus: current?.status ?? null, voucherId: escaped.id, reversalVoucherId: compensation.voucherId, pendingApproval: Boolean(compensation.pendingApproval) }, actor);
        });
        if (compensation.pendingApproval) throw new PayoutError("The item changed while the payout was being recorded. The payout voucher has been reversed, but that reversal voucher is waiting for accounting approval — approve it before retrying.", 409, "VOUCHER_PENDING_APPROVAL");
      }
      throw e;
    }
  }

  /**
   * The bank reported the transfer as failed / returned. The payout voucher
   * stays posted until the return is confirmed (D1): confirmReversal posts the
   * dedicated reversal voucher that restores the vendor's balance.
   */
  async function failItem(itemId: string, input: any, actor: Actor) {
    const reason = reasonOf(input?.reason, 5, "failure reason");
    const failureCode = cleanText(input?.failureCode, 60) || null;
    const item = await itemWithBatch(itemId);
    if (item.status !== "PAID") throw new PayoutError(`Only a paid item can be marked failed (this one is ${String(item.status).toLowerCase()})`, 409, "INVALID_STATE");
    const already = await db.payoutTransaction.findFirst({ where: { itemId, event: "FAILED" }, select: { id: true } });
    if (already) throw new PayoutError("This item is already recorded as failed", 409, "INVALID_STATE");
    const result = await txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "item", itemId);
      const claimed = await tx.payoutBatchItem.updateMany({ where: { id: itemId, status: "PAID" }, data: { status: "FAILED" } });
      if (claimed.count !== 1) throw new PayoutError("The item changed at the same time. Reload and try again.", 409, "CONFLICT");
      await recordTransaction(tx, item, { event: "FAILED", method: item.method ?? "BANK_TRANSFER", reference: item.reference ?? null, failureCode, failureReason: reason, actor });
      await refreshBatch(tx, item.batchId);
      await audit(tx, "PayoutBatchItem", itemId, "ITEM_FAILED", { status: "PAID" }, { status: "FAILED", reason, failureCode }, actor);
      await recordNotification(tx, { data: { type: "SYSTEM", title: "Payout delayed", message: `Your payout of ৳${dec(item.amount).toFixed(2)} could not be completed. FinixMart is checking with the bank.`, targetType: "VENDOR", targetId: item.vendorId, actionUrl: "/vendor-dashboard/payouts" } });
      return tx.payoutBatchItem.findUnique({ where: { id: itemId } });
    });

    // Post-commit: payout failures need admin attention.
    notifyAdmins({
      type: "PAYOUT",
      title: "Payout failed",
      message: `Payout item ${itemId} (৳${dec(item.amount).toFixed(2)}) failed: ${reason}`,
      actionUrl: "/admin-dashboard/payouts",
      dedupeKey: `payout-failed:${itemId}`,
      dedupeWindowMs: null,
    }).catch((err) => console.error("payout-failed notification failed:", err));

    return result;
  }

  /** Bank confirmed the return: post the payout reversal voucher and close the item. */
  async function confirmReversal(itemId: string, input: any, actor: Actor) {
    const reason = reasonOf(input?.reason, 5, "reversal reason");
    const reversalReference = cleanText(input?.reference, 120) || null;
    const item = await itemWithBatch(itemId);
    if (item.status !== "FAILED") throw new PayoutError(`Only a failed item can be reversed (this one is ${String(item.status).toLowerCase()})`, 409, "INVALID_STATE");
    const done = await db.payoutReversal.findFirst({ where: { itemId }, select: { id: true } });
    if (done) throw new PayoutError("This item is already reversed", 409, "INVALID_STATE");
    const amount = dec(item.amount);
    const reversalDate = input?.reversedAt ? dateOf(input.reversedAt, "Reversal date") : clock();
    if (reversalDate.getTime() > clock().getTime() + 60_000) throw new PayoutError("The reversal date can't be in the future", 400, "VALIDATION");
    const { voucherId, pendingApproval } = await postReversal({ payoutItemId: item.id, vendorId: item.vendorId, amount, reversalDate, reason, createdBy: actor.userId });
    if (pendingApproval) throw new PayoutError("The reversal voucher is waiting for accounting approval. Approve it in Accounting, then confirm again.", 409, "VOUCHER_PENDING_APPROVAL");
    const result = await txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "item", itemId);
      const claimed = await tx.payoutBatchItem.updateMany({ where: { id: itemId, status: "FAILED" }, data: { status: "REVERSED" } });
      if (claimed.count !== 1) throw new PayoutError("The item changed at the same time. Reload and try again.", 409, "CONFLICT");
      const reversal = await tx.payoutReversal.create({
        data: { itemId, attemptId: `PAYOUT_TX:${itemId}`, batchId: item.batchId, vendorId: item.vendorId, amount: amount.toFixed(2), reason, voucherId, method: item.method ?? null, reversalReference, reversedBy: actor.userId, reversedAt: reversalDate, note: "Bank-confirmed return" },
      });
      await recordTransaction(tx, item, { event: "REVERSED", method: item.method ?? "BANK_TRANSFER", reference: reversalReference, actor });
      await refreshBatch(tx, item.batchId);
      await audit(tx, "PayoutBatchItem", itemId, "ITEM_REVERSED", { status: "FAILED" }, { status: "REVERSED", amount: amount.toFixed(2), reason, voucherId, reversalId: reversal.id }, actor);
      await recordNotification(tx, { data: { type: "SYSTEM", title: "Payout returned", message: `A failed payout of ৳${amount.toFixed(2)} was returned to FinixMart and credited back to your payout balance.`, targetType: "VENDOR", targetId: item.vendorId, actionUrl: "/vendor-dashboard/payouts" } });
      return { item: await tx.payoutBatchItem.findUnique({ where: { id: itemId } }), reversal, voucherId };
    });

    notifyAdmins({
      type: "PAYOUT",
      title: "Payout returned",
      message: `Payout item ${itemId} (৳${amount.toFixed(2)}) was returned by the bank and reversed.`,
      actionUrl: "/admin-dashboard/payouts",
      dedupeKey: `payout-reversed:${itemId}`,
      dedupeWindowMs: null,
    }).catch((err) => console.error("payout-reversed notification failed:", err));

    return result;
  }

  // ─── export ─────────────────────────────────────────────────────────────

  async function exportBatch(id: string, actor: Actor, opts: { fullNumbers?: boolean } = {}) {
    const b = await getBatch(id);
    if (b.status !== "APPROVED") throw new PayoutError("Only an approved batch can be exported", 409, "INVALID_STATE");
    const items = (b.items ?? []).filter((i: any) => !["CANCELLED", "HELD"].includes(i.status));
    if (!items.length) throw new PayoutError("This batch has no payable item to export", 409, "INVALID_STATE");
    const accountIds = [...new Set(items.map((i: any) => i.paymentAccountId).filter(Boolean))];
    const accounts: VendorAccountRow[] = accountIds.length ? await db.vendorPaymentAccount.findMany({ where: { id: { in: accountIds } } }) : [];
    const byId = new Map((accounts as VendorAccountRow[]).map((a) => [a.id, a]));
    const fullNumbers = Boolean(opts.fullNumbers);
    const { buffer, hash } = await buildBatchWorkbook({ ...b, totalAmount: dec(b.totalAmount).toFixed(2), items: items.map((i: any) => ({ ...i, amount: dec(i.amount).toFixed(2) })) }, byId, fullNumbers);
    const exportedAt = clock();
    await txDb.$transaction(async (tx: PayoutDb) => {
      await lock(tx, "batch", id);
      const claimed = await tx.payoutBatch.updateMany({ where: { id, status: "APPROVED" }, data: { status: "EXPORTED", exportedById: actor.userId, exportedAt, exportFormat: "xlsx", exportFileHash: hash } });
      if (claimed.count !== 1) throw new PayoutError("The batch changed at the same time. Reload and try again.", 409, "CONFLICT");
      await audit(tx, "PayoutBatch", id, "BATCH_EXPORTED", null, { hash, fullNumbers, items: items.length }, actor);
    });
    return { buffer, hash, fileName: `payout-batch-${b.batchNumber}.xlsx` };
  }

  // ─── lists, reports and vendor statement ────────────────────────────────

  async function listBatches(q: { status?: string | string[]; cycle?: string; search?: string; from?: string; to?: string; page?: number; pageSize?: number } = {}) {
    const statuses = asArray(q.status);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
    const page = Math.max(1, q.page ?? 1);
    const where: any = {
      ...(statuses?.length ? { status: { in: statuses } } : {}),
      ...(q.cycle ? { cycle: q.cycle.toUpperCase() } : {}),
      ...(q.search ? { batchNumber: { contains: q.search } } : {}),
    };
    if (q.from || q.to) where.scheduledFor = { ...(q.from ? { gte: dateOf(q.from, "From") } : {}), ...(q.to ? { lte: dateOf(q.to, "To") } : {}) };
    const [rows, total] = await Promise.all([
      db.payoutBatch.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { _count: { select: { items: true } } } }),
      db.payoutBatch.count({ where }),
    ]);
    return { rows, total, page, pageSize };
  }

  async function listItems(q: { status?: string | string[]; vendorId?: string; batchId?: string; method?: string; search?: string; from?: string; to?: string; page?: number; pageSize?: number } = {}) {
    const statuses = asArray(q.status);
    const where: any = {
      ...(statuses?.length ? { status: { in: statuses } } : {}),
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
      ...(q.batchId ? { batchId: q.batchId } : {}),
      ...(q.method ? { method: q.method } : {}),
      ...(q.search ? { OR: [{ reference: { contains: q.search } }, { maskedNumberSnapshot: { contains: q.search } }] } : {}),
    };
    if (q.from || q.to) where.paidAt = { ...(q.from ? { gte: dateOf(q.from, "From") } : {}), ...(q.to ? { lte: dateOf(q.to, "To") } : {}) };
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
    const page = Math.max(1, q.page ?? 1);
    const [items, total] = await Promise.all([
      db.payoutBatchItem.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { vendor: { select: { id: true, storeName: true } }, batch: { select: { id: true, batchNumber: true, status: true, scheduledFor: true } } } }),
      db.payoutBatchItem.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  const listAudit = (q: { entity?: string; entityId?: string; action?: string; limit?: number } = {}) =>
    db.payoutAuditLog.findMany({ where: { ...(q.entity ? { entity: q.entity } : {}), ...(q.entityId ? { entityId: q.entityId } : {}), ...(q.action ? { action: q.action } : {}) }, orderBy: { createdAt: "desc" }, take: Math.min(500, Math.max(1, q.limit ?? 300)) });

  async function overview() {
    const now = clock();
    const [pv, paidItems, openBatches, awaiting, held, failed, itemGroups, batchGroups, unverifiedAccounts] = await Promise.all([
      preview({}),
      db.payoutBatchItem.findMany({ where: { status: "PAID", paidAt: { gte: new Date(now.getTime() - 366 * DAY) } }, select: { amount: true, paidAt: true } }),
      db.payoutBatch.count({ where: { status: { in: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "EXPORTED", "PARTIALLY_PAID"] } } }),
      db.payoutBatch.count({ where: { status: "PENDING_APPROVAL" } }),
      db.payoutBatchItem.count({ where: { status: "HELD" } }),
      db.payoutBatchItem.count({ where: { status: { in: ["FAILED", "REVERSED"] } } }),
      db.payoutBatchItem.groupBy({ by: ["status"], _sum: { amount: true } }),
      db.payoutBatch.groupBy({ by: ["status"], _sum: { totalAmount: true } }),
      db.vendorPaymentAccount.count({ where: { payoutStatus: { in: ["PENDING_VERIFICATION", "REJECTED"] }, isActive: true } }),
    ]);
    const byMonth = new Map<string, Decimal>();
    for (const i of paidItems) {
      const d = new Date(new Date(i.paidAt).getTime() + 6 * 3_600_000);
      const k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      byMonth.set(k, (byMonth.get(k) ?? dec(0)).plus(dec(i.amount)));
    }
    const months: { month: string; paid: string }[] = [];
    const dn = new Date(now.getTime() + 6 * 3_600_000);
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(dn.getUTCFullYear(), dn.getUTCMonth() - i, 1));
      const k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      months.push({ month: k, paid: (byMonth.get(k) ?? dec(0)).toFixed(2) });
    }
    return {
      policy: pv.policy,
      nextPayoutDate: nextPayoutDate(pv.policy, now).toISOString(),
      totals: { ...pv.totals, openBatches, awaitingApproval: awaiting, heldItems: held, failedItems: failed, unverifiedAccounts, paid12m: months.reduce((s, m) => s.plus(m.paid), dec(0)).toFixed(2) },
      itemStatus: Object.fromEntries((itemGroups as any[]).map((g) => [g.status, dec(g._sum?.amount).toFixed(2)])),
      batchStatus: Object.fromEntries((batchGroups as any[]).map((g) => [g.status, dec(g._sum?.totalAmount).toFixed(2)])),
      paidByMonth: months,
    };
  }

  // ─── vendor side ─────────────────────────────────────────────────────────

  async function vendorSummary(vendorId: string) {
    const r = await eligibilityFor(vendorId);
    const now = clock();
    const onHold = r.eligibility.reasons.some((x) => x === "PAUSED" || x === "ON_HOLD" || x === "PLATFORM_HOLD");
    const [items, reversed, account] = await Promise.all([
      db.payoutBatchItem.findMany({
        where: { vendorId, status: { in: LIVE_ITEM } },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: { id: true, amount: true, status: true, method: true, reference: true, paidAt: true, createdAt: true, maskedNumberSnapshot: true, paymentMethod: true, batch: { select: { batchNumber: true, scheduledFor: true, status: true } } },
      }),
      db.payoutReversal.aggregate({ where: { vendorId }, _sum: { amount: true } }),
      resolvePayoutAccount(db, vendorId, now),
    ]);
    const status = onHold ? "ON_HOLD" : r.eligibility.reasons.includes("NO_VERIFIED_ACCOUNT") ? "ACCOUNT_UNVERIFIED" : r.eligibility.payable ? "ELIGIBLE" : r.eligibility.reasons.includes("BELOW_THRESHOLD") ? "BELOW_THRESHOLD" : "NOTHING_DUE";
    return {
      totalBalance: r.eligibility.balance,
      available: onHold ? "0.00" : r.eligibility.available,
      pending: r.eligibility.pendingInWindow,
      onHold: onHold ? r.eligibility.available : "0.00",
      inProcess: r.eligibility.inOpenBatches,
      totalPaid: r.totalPaid,
      totalReversed: dec(reversed._sum?.amount).toFixed(2),
      lastPayoutAt: r.lastPayoutAt,
      nextPayoutDate: r.nextPayoutDate,
      payoutAccount: account ? { method: account.type, providerName: account.mobileProvider ?? null, holder: accountHolder(account), maskedNumber: maskAccountNumber(rawAccountNumber(account)), isDefault: true } : null,
      schedule: { cycle: r.rule.cycle, minThreshold: r.rule.minThreshold, holdWindowDays: Math.max(r.rule.settlementDelayDays, r.rule.refundWindowDays) },
      status,
      // Never expose admin-only notes (hold reason text) beyond a generic flag.
      history: items.map((i: any) => ({ ...i, amount: dec(i.amount).toFixed(2), status: i.status === "HELD" ? "ON_HOLD" : i.status })),
    };
  }

  const statementNote = (status: string) => {
    switch (status) {
      case "PAID": return "Paid";
      case "FAILED": return "Failed transfer — under review";
      case "REVERSED": return "Returned to FinixMart and credited back";
      case "HELD": return "On hold";
      case "APPROVED": return "Approved — scheduled";
      default: return "Scheduled";
    }
  };

  async function statementRows(vendorId: string, q: { from?: string; to?: string; status?: string | string[]; page?: number; pageSize?: number } = {}) {
    const statuses = asArray(q.status);
    const where: any = { vendorId, ...(statuses?.length ? { status: { in: statuses } } : {}) };
    if (q.from || q.to) {
      const range = { ...(q.from ? { gte: dateOf(q.from, "From") } : {}), ...(q.to ? { lte: dateOf(q.to, "To") } : {}) };
      where.OR = [{ paidAt: range }, { AND: [{ paidAt: null }, { createdAt: range }] }];
    }
    const pageSize = Math.min(200, Math.max(1, q.pageSize ?? 50));
    const page = Math.max(1, q.page ?? 1);
    const [items, total] = await Promise.all([
      db.payoutBatchItem.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize, include: { batch: { select: { batchNumber: true, scheduledFor: true } } } }),
      db.payoutBatchItem.count({ where }),
    ]);
    const rows = (items as any[]).map((i) => ({
      id: i.id,
      date: new Date(i.paidAt ?? i.createdAt).toISOString(),
      batch: i.batch?.batchNumber ?? "",
      status: i.status,
      amount: dec(i.amount).toFixed(2),
      method: i.method ?? i.paymentMethod ?? null,
      reference: i.reference ?? null,
      maskedNumber: i.maskedNumberSnapshot ?? null,
      note: statementNote(i.status),
    }));
    const sumOf = (set: string[]) => (items as any[]).filter((i) => set.includes(i.status)).reduce((s, i) => s.plus(dec(i.amount)), dec(0)).toFixed(2);
    return {
      rows,
      total,
      page,
      pageSize,
      range: { from: q.from ?? null, to: q.to ?? null },
      totals: { paid: sumOf(["PAID"]), reversed: sumOf(["REVERSED"]), failed: sumOf(["FAILED"]), pending: sumOf(["PENDING", "APPROVED", "HELD"]) },
    };
  }

  const vendorStatement = (vendorId: string, q: { from?: string; to?: string; status?: string | string[]; page?: number; pageSize?: number } = {}) => statementRows(vendorId, q);

  async function vendorStatementExport(vendorId: string, q: { from?: string; to?: string } = {}) {
    const st = await statementRows(vendorId, { ...q, page: 1, pageSize: 5000 });
    const { buffer, hash } = await buildStatementWorkbook(vendorId, st.rows.map((r) => ({ date: r.date.slice(0, 10), batch: r.batch, status: r.status, amount: Number(r.amount), method: r.method, reference: r.reference, note: r.note })), { from: st.range.from ?? undefined, to: st.range.to ?? undefined });
    return { buffer, hash, fileName: `payout-statement-${vendorId}-${q.from ?? "all"}-${q.to ?? "now"}.xlsx` };
  }

  // ─── job ─────────────────────────────────────────────────────────────────

  /**
   * On a payout day, for every active cycle with autoPropose on, draft at most
   * one system batch per (cycle, periodKey) into PENDING_APPROVAL. Never
   * approves and never pays.
   */
  async function runAutoPropose(now = clock()) {
    const policy = await getPolicy();
    if (!policy.autoPropose || policy.holdAll) return 0;
    const rows = await db.payoutCycleSetting.findMany();
    const byCycle = new Map<string, any>((rows as any[]).map((r) => [r.cycle, r]));
    let created = 0;
    for (const cycle of PAYOUT_CYCLES) {
      const row = byCycle.get(cycle) ?? null;
      const active = row ? row.active !== false : policy.cycle === cycle;
      if (!active) continue;
      const p = applyCycleSetting(policy, row, cycle);
      if (!isPayoutDay(p, now)) continue;
      const periodKey = periodKeyFor(cycle, now);
      const exists = await db.payoutBatch.findFirst({ where: { cycle, periodKey, systemCreated: true }, select: { id: true } });
      if (exists) continue;
      try {
        const batch = await createBatch({ scheduledFor: nextPayoutDate(p, now).toISOString(), cycle }, null, { system: true, cycle, periodKey, submit: true });
        if (batch) created++;
      } catch (e) {
        if (e instanceof PayoutError && (e.code === "NOTHING_TO_PAY" || e.code === "ALREADY_IN_BATCH")) continue;
        if ((e as { code?: string })?.code === "P2002") continue;
        throw e;
      }
    }
    return created;
  }

  return {
    getPolicy, setPolicy, listRules, setRule, setVendorState,
    getCycleSettings, setCycleSetting,
    eligibilityFor, preview,
    listAccounts, listAllAccounts, createAccount, updateAccount, makeAccountDefault, verifyAccount, rejectAccount, disableAccount,
    createBatch, submitBatch, refreshAccountSnapshots, getBatch, approveBatch, cancelBatch, holdItem, resumeItem, releaseItem, cancelItem, getItem,
    markItemPaid, failItem, confirmReversal,
    addProof, listProofs, proofFor, proofSignedUrl,
    exportBatch, listBatches, listItems, listTransactions, listAudit, overview,
    vendorSummary, vendorStatement, vendorStatementExport, runAutoPropose,
  };
}

export type PayoutService = ReturnType<typeof createPayoutService>;
let singleton: PayoutService | null = null;
export const payoutService = (): PayoutService => (singleton ??= createPayoutService());
