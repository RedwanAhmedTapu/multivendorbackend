// tests/payout-races.local.test.ts
//
// P6 race matrix — runs ONLY against a disposable LOCAL Postgres.
// The file is inert unless PAYOUT_RACE_DB=1 AND both DATABASE_URL/DIRECT_URL
// point at the same localhost/127.0.0.1 database (same guard rules as
// .tmp/db-guard.mjs). It never touches a hosted database.
//
// Races covered:
//   1. double postVoucher           -> one POST, one "Only DRAFT…", ledger once
//   2. double performVoucherReversal -> one mirror, one REVERSE audit, counters once
//   3. double markItemPaid          -> one CONFIRMED transaction, one voucher pair
//   4. holdItem vs markItemPaid     -> one state, money only when PAID
//   5. double exportBatch           -> one EXPORTED claim, one 409, one audit row
//
// Run (local only):
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55433/finix_payout_step3 \
//   DIRECT_URL=postgresql://postgres:postgres@127.0.0.1:55433/finix_payout_step3 \
//   PAYOUT_RACE_DB=1 npx tsx --test tests/payout-races.local.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function localTarget(name: "DATABASE_URL" | "DIRECT_URL") {
  const raw = process.env[name];
  if (!raw || /supabase/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return null;
  if (!LOCAL_HOSTS.has(url.hostname)) return null;
  return { host: url.hostname, port: url.port || "5432", db: url.pathname.replace(/^\//, "") };
}

const target = localTarget("DATABASE_URL");
const direct = localTarget("DIRECT_URL");
const ENABLED = process.env.PAYOUT_RACE_DB === "1" && Boolean(target && direct) &&
  target!.host === direct!.host && target!.port === direct!.port && target!.db === direct!.db;

const SUFFIX = randomBytes(4).toString("hex");
const TAG = `RACE-${SUFFIX}`;

type Outcome = { ok: true; value: any } | { ok: false; error: Error };

async function allSettledPair(run: Array<() => Promise<any>>): Promise<Outcome[]> {
  const settled = await Promise.allSettled(run.map((fn) => fn()));
  return settled.map((s) => (s.status === "fulfilled" ? { ok: true, value: s.value } : { ok: false, error: s.reason as Error }));
}

const rejection = (o: Outcome): Error => {
  assert.equal(o.ok, false, "expected this call to be rejected");
  return (o as { ok: false; error: Error }).error;
};

test("race matrix (local disposable DB only)", { skip: ENABLED ? false : "set PAYOUT_RACE_DB=1 with both URLs on the local disposable DB" }, async (t) => {
  const { PrismaClient } = await import("@prisma/client");
  const { Decimal } = await import("@prisma/client/runtime/library");
  const { AccountingService } = await import("../src/services/accounting.services.ts");
  const { createPayoutService } = await import("../src/modules/payouts/payout.service.ts");

  const db = new PrismaClient();
  const accounting = new AccountingService();
  const payouts = createPayoutService();
  const adminId = `race-admin-${SUFFIX}`;
  const approverId = `race-approver-${SUFFIX}`;
  const primaryVendorId = `race-vendor-${SUFFIX}-0`;
  const vendorIds: string[] = [primaryVendorId];
  const batchIds: string[] = [];
  const itemIds: string[] = [];

  const admin = { userId: adminId, name: "Race Admin" };
  const now = new Date();

  /** A vendor with its payable cache and its own COA. The one-open-item index
   *  means concurrent/pending items must each live under their own vendor. */
  async function newVendor() {
    const id = `race-vendor-${SUFFIX}-${vendorIds.length}`;
    vendorIds.push(id);
    await db.vendor.create({ data: { id, storeName: `Race Store ${id}` } });
    await db.vendorPayable.create({ data: { vendorId: id, balance: "1000.00", totalPayable: "1000.00", totalSales: "1000.00", totalOrders: 1 } });
    await accounting.seedVendorCOA(id, adminId);
    return id;
  }

  type BatchRef = { id: string; vendorId: string };

  async function newBatch(status: "APPROVED" | "DRAFT", vendorId: string): Promise<BatchRef> {
    const id = `${TAG}-B${batchIds.length + 1}`;
    batchIds.push(id);
    await db.payoutBatch.create({
      data: {
        id,
        batchNumber: `${TAG}-${batchIds.length}`,
        scheduledFor: now,
        status,
        totalAmount: "100.00",
        vendorCount: 1,
        createdById: adminId,
        // payout_batches_approver_differs: maker and checker must be different users.
        approvedById: status === "APPROVED" ? approverId : null,
        approvedAt: status === "APPROVED" ? now : null,
      },
    });
    return { id, vendorId };
  }

  async function newItem(batch: BatchRef, status: "APPROVED" | "PENDING" = "APPROVED", amount = "100.00") {
    const id = `${TAG}-I${itemIds.length + 1}`;
    itemIds.push(id);
    await db.payoutBatchItem.create({
      data: { id, batchId: batch.id, vendorId: batch.vendorId, amount, status, calculation: { race: true } },
    });
    return id;
  }

  const payoutVouchersFor = (itemId: string) =>
    db.voucher.findMany({ where: { referenceType: "payout_batch_item", referenceId: itemId }, orderBy: { voucherNumber: "asc" } });

  const attempt = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      console.error(`[race-matrix] cleanup step "${label}" skipped: ${(err as Error).message.split("\n")[0]}`);
    }
  };

  try {
    // ── fixtures ───────────────────────────────────────────────────────────
    await db.user.create({ data: { id: adminId, name: "Race Admin", email: `${adminId}@race.local`, password: "race-only", role: "ADMIN" } });
    await db.user.create({ data: { id: approverId, name: "Race Approver", email: `${approverId}@race.local`, password: "race-only", role: "ADMIN" } });
    const vendorId = primaryVendorId;
    await db.vendor.create({ data: { id: vendorId, storeName: `Race Store ${vendorId}` } });
    await db.vendorPayable.create({
      data: { vendorId, balance: "1000.00", totalPayable: "1000.00", totalSales: "1000.00", totalOrders: 1 },
    });
    // Shared platform COA (idempotent) + this vendor's COA.
    await accounting.seedPlatformCOA(adminId);
    await accounting.seedVendorCOA(vendorId, adminId);
    const vendorCash = await db.chartOfAccount.findFirstOrThrow({ where: { entityType: "VENDOR", entityId: vendorId, name: "Cash at Bank Account" } });
    const vendorReceivable = await db.chartOfAccount.findFirstOrThrow({ where: { entityType: "VENDOR", entityId: vendorId, name: "Receivable from Platform" } });
    const platformCash = await db.chartOfAccount.findFirstOrThrow({ where: { entityType: "ADMIN", entityId: null, name: "Cash in Operating Bank Account" } });
    const platformPayables = await db.chartOfAccount.findFirstOrThrow({ where: { entityType: "ADMIN", entityId: null, name: "Vendor Payables" } });

    // ── 1. double post ─────────────────────────────────────────────────────
    await t.test("1. two concurrent posts of one DRAFT voucher → exactly one post", async () => {
      const voucher = await accounting.createVoucher({
        voucherType: "ADJUSTMENT",
        entityType: "ADMIN",
        narration: `${TAG} double-post`,
        entries: [
          { accountId: platformCash.id, debitAmount: 50, description: "race" },
          { accountId: platformPayables.id, creditAmount: 50, description: "race" },
        ],
        createdBy: adminId,
        idempotencyKey: `${TAG}-POST`,
      });
      const outcomes = await allSettledPair([
        () => accounting.postVoucher(voucher!.id, adminId),
        () => accounting.postVoucher(voucher!.id, adminId),
      ]);
      assert.equal(outcomes.filter((o) => o.ok).length, 1, "exactly one post must win");
      // A loser that started before the winner committed hits the guarded claim
      // ("Only DRAFT…"); one that starts after reads the cleared draft entries
      // first ("No draft entries found"). Both mean the same thing: it posted
      // nothing. (Observation logged in .tmp/DECISIONS.md D36.)
      assert.match(rejection(outcomes.find((o) => !o.ok)!).message, /Only DRAFT vouchers can be posted|No draft entries found/);

      const [row, ledger, drafts, posts] = await Promise.all([
        db.voucher.findUniqueOrThrow({ where: { id: voucher!.id } }),
        db.ledgerEntry.count({ where: { voucherId: voucher!.id } }),
        db.voucherDraftEntry.count({ where: { voucherId: voucher!.id } }),
        db.accountingAudit.count({ where: { entityName: "vouchers", entityId: voucher!.id, action: "POST" } }),
      ]);
      assert.equal(row.status, "POSTED");
      assert.equal(ledger, 2, "ledger rows inserted once");
      assert.equal(drafts, 0, "draft entries cleared once");
      assert.equal(posts, 1, "one POST audit row");
    });

    // ── 2. double reversal ────────────────────────────────────────────────
    await t.test("2. two concurrent reversals → one mirror, counters move once", async () => {
      const before = await db.vendorPayable.findUniqueOrThrow({ where: { vendorId } });
      const voucher = await accounting.createVoucher({
        voucherType: "RECEIPT",
        entityType: "VENDOR",
        entityId: vendorId,
        narration: `${TAG} reversal subject`,
        entries: [
          { accountId: vendorCash.id, debitAmount: 500, description: "race" },
          { accountId: vendorReceivable.id, creditAmount: 500, description: "race" },
        ],
        createdBy: adminId,
        idempotencyKey: `${TAG}-REV`,
      });
      await accounting.postVoucher(voucher!.id, adminId);
      const afterPost = await db.vendorPayable.findUniqueOrThrow({ where: { vendorId } });
      assert.equal(new Decimal(afterPost.balance).toString(), new Decimal(before.balance).minus(500).toString(), "post applied -500 once");

      const outcomes = await allSettledPair([
        () => accounting.performVoucherReversal(voucher!.id, "race reversal reason", { actorUserId: adminId }),
        () => accounting.performVoucherReversal(voucher!.id, "race reversal reason", { actorUserId: adminId }),
      ]);
      assert.equal(outcomes.filter((o) => o.ok).length, 1, "exactly one reversal must win");
      assert.match(rejection(outcomes.find((o) => !o.ok)!).message, /Already reversed|Only POSTED vouchers can be reversed/);

      const mirrors = await db.voucher.findMany({ where: { reversalOfId: voucher!.id } });
      const [original, ledgerTotal, reverses, payable] = await Promise.all([
        db.voucher.findUniqueOrThrow({ where: { id: voucher!.id } }),
        db.ledgerEntry.count({ where: { voucherId: { in: [voucher!.id, ...mirrors.map((m) => m.id)] } } }),
        db.accountingAudit.count({ where: { entityName: "vouchers", entityId: voucher!.id, action: "REVERSE" } }),
        db.vendorPayable.findUniqueOrThrow({ where: { vendorId } }),
      ]);
      assert.equal(original.isReversed, true);
      assert.equal(original.status, "REVERSED");
      assert.equal(mirrors.length, 1, "exactly one reversal voucher");
      assert.equal(mirrors[0].idempotencyKey, `VOUCHER_REVERSAL:${voucher!.id}`);
      assert.equal(ledgerTotal, 4, "original + mirror ledger rows, each once");
      assert.equal(reverses, 1, "one REVERSE audit row");
      assert.equal(new Decimal(payable.balance).toString(), new Decimal(before.balance).toString(), "balance restored once");
      assert.equal(new Decimal(payable.totalReversedAmount).toString(), new Decimal(before.totalReversedAmount).plus(500).toString());
      assert.equal(payable.totalReversals, before.totalReversals + 1);
      assert.equal(new Decimal(payable.totalPayable).toString(), new Decimal(before.totalPayable).toString(), "reversal must not inflate totalPayable");
    });

    // ── 3. double mark-paid ───────────────────────────────────────────────
    await t.test("3. two concurrent mark-paid calls → one confirmation, one voucher pair", async () => {
      const mv = await newVendor();
      const batch = await newBatch("APPROVED", mv);
      const itemId = await newItem(batch, "APPROVED");
      await db.payoutItemProof.create({ data: { itemId, type: "RECEIPT_IMAGE", fileKey: `${TAG}/receipt.png`, mimeType: "image/png", byteSize: 10, uploadedBy: adminId } });
      const before = await db.vendorPayable.findUniqueOrThrow({ where: { vendorId: mv } });

      const outcomes = await allSettledPair([
        () => payouts.markItemPaid(itemId, { reference: `${TAG}-1`, trxId: "TRX-RACE-1", method: "BANK_TRANSFER", paidAt: now }, admin),
        () => payouts.markItemPaid(itemId, { reference: `${TAG}-2`, trxId: "TRX-RACE-2", method: "BANK_TRANSFER", paidAt: now }, admin),
      ]);
      assert.ok(outcomes.some((o) => o.ok), "at least the winning call must succeed");
      for (const o of outcomes.filter((x) => !x.ok)) {
        assert.match(rejection(o).message, /changed at the same time|Only an approved item/);
      }

      const [item, confirmed, vouchers, payable] = await Promise.all([
        db.payoutBatchItem.findUniqueOrThrow({ where: { id: itemId } }),
        db.payoutTransaction.count({ where: { itemId, event: "CONFIRMED" } }),
        payoutVouchersFor(itemId),
        db.vendorPayable.findUniqueOrThrow({ where: { vendorId: mv } }),
      ]);
      assert.equal(item.status, "PAID");
      assert.equal(confirmed, 1, "one CONFIRMED transaction");
      assert.equal(vouchers.length, 2, "one PAYOUT + one RECEIPT voucher");
      assert.equal(new Decimal(payable.balance).toString(), new Decimal(before.balance).minus(100).toString(), "balance moved once");
      assert.equal(new Decimal(payable.totalPaid).toString(), new Decimal(before.totalPaid).plus(100).toString(), "totalPaid moved once");
      assert.equal(payable.totalPayouts, before.totalPayouts + 1);
    });

    // ── 4. hold vs mark-paid ──────────────────────────────────────────────
    await t.test("4. hold racing mark-paid → one state, money only follows PAID", async () => {
      for (let round = 0; round < 3; round++) {
        const mv = await newVendor();
        const batch = await newBatch("APPROVED", mv);
        const itemId = await newItem(batch, "APPROVED");
        await db.payoutItemProof.create({ data: { itemId, type: "RECEIPT_IMAGE", fileKey: `${TAG}/r${round}.png`, mimeType: "image/png", byteSize: 10, uploadedBy: adminId } });
        const before = await db.vendorPayable.findUniqueOrThrow({ where: { vendorId: mv } });

        await allSettledPair([
          () => payouts.markItemPaid(itemId, { reference: `${TAG}-H${round}`, trxId: "TRX-RACE-H", method: "BANK_TRANSFER", paidAt: now }, admin),
          () => payouts.holdItem(itemId, "race hold", admin),
        ]);

        const [item, payable, vouchers] = await Promise.all([
          db.payoutBatchItem.findUniqueOrThrow({ where: { id: itemId } }),
          db.vendorPayable.findUniqueOrThrow({ where: { vendorId: mv } }),
          payoutVouchersFor(itemId),
        ]);
        assert.ok(["PAID", "HELD"].includes(item.status), `unexpected item state ${item.status}`);
        const posted = vouchers.filter((v) => v.status === "POSTED");
        if (item.status === "PAID") {
          assert.equal(posted.length, 2, "paid item has its voucher pair posted");
          assert.equal(new Decimal(payable.balance).toString(), new Decimal(before.balance).minus(100).toString());
        } else {
          // Claim-first: the hold owned the item row before any voucher was
          // posted, so the ledger is untouched — no payout pair to compensate.
          assert.equal(new Decimal(payable.balance).toString(), new Decimal(before.balance).toString(), "held item must not move the vendor balance");
          assert.equal(new Decimal(payable.totalPaid).toString(), new Decimal(before.totalPaid).toString(), "held item must not count as paid");
          assert.equal(vouchers.length, 0, "a winning hold leaves no voucher rows behind (draft or posted)");
          assert.equal(
            new Decimal(payable.totalReversedAmount ?? 0).toString(),
            new Decimal(before.totalReversedAmount ?? 0).toString(),
            "no compensation reversal counters moved",
          );
        }
      }
    });

    // ── 5. double export ─────────────────────────────────────────────────
    await t.test("5. two concurrent exports → one EXPORTED claim", async () => {
      const mv = await newVendor();
      const batch = await newBatch("APPROVED", mv);
      await newItem(batch, "APPROVED");
      const outcomes = await allSettledPair([
        () => payouts.exportBatch(batch.id, admin),
        () => payouts.exportBatch(batch.id, admin),
      ]);
      assert.equal(outcomes.filter((o) => o.ok).length, 1, "exactly one export must win");
      assert.match(rejection(outcomes.find((o) => !o.ok)!).message, /changed at the same time|Only an approved batch/);
      const [row, exportedAudits] = await Promise.all([
        db.payoutBatch.findUniqueOrThrow({ where: { id: batch.id } }),
        db.payoutAuditLog.count({ where: { entity: "PayoutBatch", entityId: batch.id, action: "BATCH_EXPORTED" } }),
      ]);
      assert.equal(row.status, "EXPORTED");
      assert.ok(row.exportFileHash, "file hash recorded once");
      assert.equal(exportedAudits, 1, "one export audit row");
    });
  } finally {
    // Best-effort cleanup. Append-only tables (proofs, transactions, ledger,
    // payout/accounting audit) refuse DELETE by trigger and are left behind;
    // the database is disposable.
    await attempt("vouchers", async () => {
      const voucherIds = (await db.voucher.findMany({
        where: { OR: [{ idempotencyKey: { contains: TAG } }, ...itemIds.map((id) => ({ idempotencyKey: { contains: id } }))] },
        select: { id: true },
      })).map((v) => v.id);
      if (!voucherIds.length) return;
      await db.ledgerEntry.deleteMany({ where: { voucherId: { in: voucherIds } } }).catch(() => undefined);
      await db.voucherDraftEntry.deleteMany({ where: { voucherId: { in: voucherIds } } }).catch(() => undefined);
      await db.voucher.deleteMany({ where: { id: { in: voucherIds } } });
    });
    await attempt("payout rows", async () => {
      await db.payoutItemProof.deleteMany({ where: { itemId: { in: itemIds } } }).catch(() => undefined);
      await db.payoutTransaction.deleteMany({ where: { itemId: { in: itemIds } } }).catch(() => undefined);
      await db.payoutBatchItem.deleteMany({ where: { id: { in: itemIds } } });
      await db.payoutBatch.deleteMany({ where: { id: { in: batchIds } } });
    });
    for (const id of vendorIds) {
      await attempt(`vendor ${id}`, async () => {
        await db.vendorPayable.deleteMany({ where: { vendorId: id } });
        await db.chartOfAccount.deleteMany({ where: { entityType: "VENDOR", entityId: id } });
        await db.vendorPaymentAccount.deleteMany({ where: { vendorId: id } });
        await db.vendor.deleteMany({ where: { id } });
      });
    }
    await attempt("users", async () => {
      await db.accountingAudit.deleteMany({ where: { userId: { in: [adminId, approverId] } } }).catch(() => undefined);
      await db.user.deleteMany({ where: { id: { in: [adminId, approverId] } } });
    });
    await db.$disconnect();
  }
});
