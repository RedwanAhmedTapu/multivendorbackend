// tests/ads-cpc-payments.test.ts
//
// DB-free tests for the advertisement payment + CPC billing core:
//   - debitWalletForClick / creditWalletTopup atomicity and idempotency
//   - recordClick dedupe (hour bucket), budget caps, insufficient balance
//   - settleTopupPayment double-settle safety
//   - ads-payment handleCallback: unknown/gateway-mismatch/already-paid,
//     EPS + PayStation amount verification, SSLCommerz mismatch handling
//
// Run: npx tsx --test tests/ads-cpc-payments.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma, prismaDirect } from "../src/config/prisma.ts";
import { paymentService } from "../src/services/payment.service.ts";
import { epsService } from "../src/services/eps.service.ts";
import { paystationService } from "../src/services/paystation.service.ts";
import {
  debitWalletForClick,
  creditWalletTopup,
  recordClick,
  settleTopupPayment,
} from "../src/modules/ads/ads.service.ts";
import { handleCallback } from "../src/modules/ads/ads-payment.service.ts";

type Row = Record<string, any>;

/** Install temporary method overrides; restored after fn() settles. */
async function withStubs<T>(stubs: [object, string, any][], fn: () => Promise<T>): Promise<T> {
  const restores: (() => void)[] = [];
  try {
    for (const [o, k, v] of stubs) {
      const orig = (o as any)[k];
      (o as any)[k] = v;
      restores.push(() => ((o as any)[k] = orig));
    }
    return await fn();
  } finally {
    for (const r of restores.reverse()) r();
  }
}

const p2002 = () => Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

// ── fake wallet tx ────────────────────────────────────────────────────────
// Simulates vendorAdWallet + vendorAdWalletTxn with REAL guard semantics:
// updateMany only decrements when balance >= amount (mirrors the atomic
// conditional update the service issues).

function fakeWallet(balance: number, opts: { txnCreate?: (data: Row) => any } = {}) {
  const state = { balance };
  const txns: Row[] = [];
  const tx: Row = {
    vendorAdWallet: {
      upsert: async ({ create, update }: Row) => {
        if (state.balance === undefined) state.balance = Number(create.balance ?? 0);
        else if (update?.balance?.increment !== undefined) state.balance += Number(update.balance.increment);
        return { id: "W1", vendorId: "V1", balance: state.balance };
      },
      findUnique: async () => ({ id: "W1", vendorId: "V1", balance: state.balance }),
      updateMany: async ({ where, data }: Row) => {
        const gte = where?.balance?.gte;
        if (gte !== undefined && !(state.balance >= Number(gte))) return { count: 0 };
        if (data?.balance?.decrement !== undefined) state.balance -= Number(data.balance.decrement);
        if (data?.balance?.increment !== undefined) state.balance += Number(data.balance.increment);
        return { count: 1 };
      },
      update: async ({ data }: Row) => {
        if (data?.balance?.decrement !== undefined) state.balance -= Number(data.balance.decrement);
        if (data?.balance?.increment !== undefined) state.balance += Number(data.balance.increment);
        return { id: "W1", balance: state.balance };
      },
    },
    vendorAdWalletTxn: {
      create: async ({ data }: Row) => {
        if (opts.txnCreate) {
          const r = opts.txnCreate(data);
          if (r instanceof Error) throw r;
        }
        txns.push(data);
        return data;
      },
      findMany: async () => txns,
    },
  };
  return { tx, state, txns };
}

// ═══ wallet primitives ════════════════════════════════════════════════════

test("debitWalletForClick: sufficient balance debits and writes ledger", async () => {
  const { tx, state, txns } = fakeWallet(100);
  const r = await debitWalletForClick(tx, { vendorId: "V1", amount: 5, idempotencyKey: "k1", adCampaignId: "AD1" });
  assert.equal(r.debited, true);
  assert.equal(state.balance, 95);
  assert.equal(txns.length, 1);
  assert.equal(txns[0].type, "AD_SPEND");
  assert.equal(Number(txns[0].balanceAfter), 95);
});

test("debitWalletForClick: insufficient balance never goes negative", async () => {
  const { tx, state, txns } = fakeWallet(3);
  const r = await debitWalletForClick(tx, { vendorId: "V1", amount: 5, idempotencyKey: "k2", adCampaignId: "AD1" });
  assert.equal(r.debited, false);
  assert.equal(state.balance, 3);
  assert.equal(txns.length, 0);
});

test("debitWalletForClick: concurrent drain (updateMany count 0) is a no-op", async () => {
  const { tx, state, txns } = fakeWallet(100);
  tx.vendorAdWallet.updateMany = async () => ({ count: 0 }); // another tx took the funds
  const r = await debitWalletForClick(tx, { vendorId: "V1", amount: 5, idempotencyKey: "k3", adCampaignId: "AD1" });
  assert.equal(r.debited, false);
  assert.equal(state.balance, 100);
  assert.equal(txns.length, 0);
});

test("debitWalletForClick: ledger P2002 (replay) reports not-debited", async () => {
  const { tx, state } = fakeWallet(100, { txnCreate: () => p2002() });
  const r = await debitWalletForClick(tx, { vendorId: "V1", amount: 5, idempotencyKey: "k4", adCampaignId: "AD1" });
  assert.equal(r.debited, false);
  // Balance was decremented inside the tx but the txn insert failed → the
  // caller's transaction rolls back, so no money is lost or double-counted.
  assert.equal(state.balance, 95);
});

test("creditWalletTopup: credits once; P2002 replay credits nothing", async () => {
  const ok = fakeWallet(10);
  const r1 = await creditWalletTopup(ok.tx, { vendorId: "V1", amount: 50, idempotencyKey: "topup-1" });
  assert.equal(r1.credited, true);
  assert.equal(ok.state.balance, 60);
  assert.equal(Number(ok.txns[0].balanceAfter), 60);

  const dup = fakeWallet(10, { txnCreate: () => p2002() });
  const r2 = await creditWalletTopup(dup.tx, { vendorId: "V1", amount: 50, idempotencyKey: "topup-1" });
  assert.equal(r2.credited, false);
});

// ═══ settleTopupPayment idempotency ═══════════════════════════════════════

test("settleTopupPayment: PENDING→PAID credits wallet; second call is ALREADY", async () => {
  const { tx, state, txns } = fakeWallet(0);
  let payment: Row = { id: "TP1", vendorId: "V1", amount: 100, status: "PENDING", transactionId: null };
  tx.adTopupPayment = {
    findUnique: async () => payment,
    update: async ({ data }: Row) => {
      payment = { ...payment, ...data };
      return payment;
    },
  };
  await withStubs([[prisma, "$transaction", async (fn: any) => fn(tx)]], async () => {
    const r1 = await settleTopupPayment("TP1", "GW-REF-1");
    assert.equal(r1.outcome, "PAID");
    assert.equal(state.balance, 100);
    assert.equal(txns.length, 1);
    assert.equal(txns[0].idempotencyKey, "topup-credit-TP1");

    const r2 = await settleTopupPayment("TP1", "GW-REF-1");
    assert.equal(r2.outcome, "ALREADY");
    assert.equal(state.balance, 100, "duplicate settle must not double-credit");
    assert.equal(txns.length, 1);
  });
});

test("settleTopupPayment: FAILED payment is SKIPPED, never credited", async () => {
  const { tx, state } = fakeWallet(0);
  tx.adTopupPayment = {
    findUnique: async () => ({ id: "TP2", vendorId: "V1", amount: 100, status: "FAILED" }),
    update: async () => ({}),
  };
  await withStubs([[prisma, "$transaction", async (fn: any) => fn(tx)]], async () => {
    const r = await settleTopupPayment("TP2");
    assert.equal(r.outcome, "SKIPPED");
    assert.equal(state.balance, 0);
  });
});

// ═══ recordClick: dedupe, budgets, billing ════════════════════════════════

function cpcAd(over: Row = {}): Row {
  return {
    id: "AD1", vendorId: "V1", billingModel: "CPC", status: "ACTIVE",
    bidCpc: 5, dailyBudget: 100, totalBudget: null, spentToday: 0,
    startAt: new Date(Date.now() - 86400000), endAt: null,
    vendor: { status: "ACTIVE" },
    ...over,
  };
}

function clickTx(opts: { walletBalance?: number; createError?: any } = {}) {
  const wallet = fakeWallet(opts.walletBalance ?? 100);
  const stats: Row[] = [];
  const clicks: Row[] = [];
  const tx: Row = {
    ...wallet.tx,
    adClick: {
      create: async ({ data }: Row) => {
        if (opts.createError) throw opts.createError;
        const row = { id: `CLK${clicks.length + 1}`, ...data };
        clicks.push(row);
        return row;
      },
      update: async ({ data }: Row) => Object.assign(clicks[clicks.length - 1] ?? {}, data),
    },
    adDailyStat: { upsert: async ({ create, update }: Row) => (stats.push({ create, update }), create) },
    adCampaign: {
      update: async () => ({}),
      findUnique: async () => ({ spentToday: 5, dailyBudget: 100 }),
      updateMany: async () => ({ count: 1 }),
    },
  };
  return { tx, wallet, stats, clicks };
}

test("recordClick: valid CPC click debits wallet once and stats the click", async () => {
  const { tx, wallet, stats } = clickTx({ walletBalance: 50 });
  const ad = cpcAd();
  await withStubs(
    [
      [prisma.adCampaign, "findUnique", async () => ad],
      [prisma, "$transaction", async (fn: any) => fn(tx)],
    ],
    async () => {
      const r = await recordClick({ adCampaignId: "AD1", viewerKey: "viewer-1" });
      assert.equal(r.charged, true);
      assert.equal(wallet.state.balance, 45);
      assert.equal(stats.length, 1);
      assert.equal(stats[0].create.clicks, 1);
    },
  );
});

test("recordClick: duplicate (same viewer+target+hour) is deduped, never double-charged", async () => {
  const { tx, wallet } = clickTx({ createError: p2002() });
  const ad = cpcAd();
  await withStubs(
    [
      [prisma.adCampaign, "findUnique", async () => ad],
      [prisma, "$transaction", async (fn: any) => fn(tx)],
    ],
    async () => {
      const r = await recordClick({ adCampaignId: "AD1", viewerKey: "viewer-1" });
      assert.equal(r.charged, false);
      assert.equal(r.reason, "DEDUPE");
      assert.equal(wallet.state.balance, 100);
    },
  );
});

test("recordClick: insufficient balance keeps click but charges 0", async () => {
  const { tx, wallet, clicks } = clickTx({ walletBalance: 2 }); // bidCpc = 5
  const ad = cpcAd();
  await withStubs(
    [
      [prisma.adCampaign, "findUnique", async () => ad],
      [prisma, "$transaction", async (fn: any) => fn(tx)],
    ],
    async () => {
      const r = await recordClick({ adCampaignId: "AD1", viewerKey: "viewer-2" });
      assert.equal(r.charged, false);
      assert.equal(r.reason, "INSUFFICIENT_BALANCE");
      assert.equal(wallet.state.balance, 2);
      assert.equal(clicks[0].chargedAmount, 0);
    },
  );
});

test("recordClick: daily budget pre-check refuses before any write", async () => {
  const { tx, wallet } = clickTx({ walletBalance: 100 });
  const ad = cpcAd({ spentToday: 98 }); // 98 + 5 > 100
  let txRan = false;
  await withStubs(
    [
      [prisma.adCampaign, "findUnique", async () => ad],
      [prisma, "$transaction", async (fn: any) => ((txRan = true), fn(tx))],
    ],
    async () => {
      const r = await recordClick({ adCampaignId: "AD1", viewerKey: "viewer-3" });
      assert.equal(r.charged, false);
      assert.equal(r.reason, "DAILY_BUDGET");
      assert.equal(txRan, false);
      assert.equal(wallet.state.balance, 100);
    },
  );
});

test("recordClick: total budget exhausted refuses", async () => {
  const { tx } = clickTx();
  const ad = cpcAd({ totalBudget: 50, spentToday: 50 });
  await withStubs(
    [
      [prisma.adCampaign, "findUnique", async () => ad],
      [prisma, "$transaction", async (fn: any) => fn(tx)],
    ],
    async () => {
      const r = await recordClick({ adCampaignId: "AD1", viewerKey: "viewer-4" });
      assert.equal(r.charged, false);
      assert.equal(r.reason, "TOTAL_BUDGET");
    },
  );
});

test("recordClick: non-CPC / inactive ad is ineligible", async () => {
  await withStubs([[prisma.adCampaign, "findUnique", async () => cpcAd({ billingModel: "FIXED_DURATION" })]], async () => {
    const r = await recordClick({ adCampaignId: "AD1", viewerKey: "v" });
    assert.equal(r.charged, false);
    assert.equal(r.reason, "INELIGIBLE");
  });
  await withStubs([[prisma.adCampaign, "findUnique", async () => null]], async () => {
    const r = await recordClick({ adCampaignId: "NOPE", viewerKey: "v" });
    assert.equal(r.charged, false);
  });
});

// ═══ ads payment callbacks ════════════════════════════════════════════════

function topupPayment(over: Row = {}): Row {
  return {
    id: "TP1", vendorId: "V1", walletId: "W1", amount: 100, currency: "BDT",
    gateway: "EPS", status: "PENDING", tranId: "TRAN123",
    paymentProviderId: "PP1", transactionId: null,
    ...over,
  };
}

/** tx for applyPaidOnce topup settlement. */
function settleTx(payment: Row, walletBalance = 0) {
  const wallet = fakeWallet(walletBalance);
  const tx: Row = {
    ...wallet.tx,
    adTopupPayment: {
      findUnique: async () => payment,
      updateMany: async ({ where, data }: Row) => {
        if (where.status && !["PENDING", "FAILED", "CANCELLED"].includes(payment.status)) return { count: 0 };
        Object.assign(payment, data);
        return { count: 1 };
      },
      update: async ({ data }: Row) => Object.assign(payment, data),
    },
    adPurchasePayment: { findUnique: async () => null, findFirst: async () => null },
  };
  return { tx, wallet };
}

test("handleCallback: unknown tranId and wrong gateway are rejected", async () => {
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => null],
      [prisma.adPurchasePayment, "findUnique", async () => null],
    ],
    async () => {
      assert.equal(await handleCallback("EPS", "NOPE"), "unknown");
      assert.equal(await handleCallback("EPS", "  "), "unknown");
    },
  );
  const p = topupPayment({ gateway: "PAYSTATION" });
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
    ],
    async () => {
      assert.equal(await handleCallback("EPS", "TRAN123"), "unknown", "gateway mismatch must not settle");
    },
  );
});

test("handleCallback: already-PAID payment short-circuits without gateway call", async () => {
  const p = topupPayment({ status: "PAID" });
  let epsCalled = false;
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [epsService, "checkTransactionStatus", async () => ((epsCalled = true), { status: "Success" })],
    ],
    async () => {
      assert.equal(await handleCallback("EPS", "TRAN123"), "paid");
      assert.equal(epsCalled, false);
    },
  );
});

test("handleCallback EPS: verified success + amount match settles and credits once", async () => {
  const p = topupPayment();
  const { tx, wallet } = settleTx(p);
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [prisma.paymentProvider, "findUnique", async () => ({ payment_credentials: [{}] })],
      [epsService, "checkTransactionStatus", async () => ({ status: "Success", totalAmount: 100 })],
      [prismaDirect, "$transaction", async (fn: any) => fn(tx)],
      [prisma.notification, "findFirst", async () => null],
      [prisma.notification, "create", async ({ data }: Row) => data],
    ],
    async () => {
      const r = await handleCallback("EPS", "TRAN123");
      assert.equal(r, "paid");
      assert.equal(p.status, "PAID");
      assert.equal(wallet.state.balance, 100);
      // Duplicate callback → idempotent, no second credit.
      const r2 = await handleCallback("EPS", "TRAN123");
      assert.equal(r2, "paid");
      assert.equal(wallet.state.balance, 100);
    },
  );
});

test("handleCallback EPS: amount mismatch stays pending, payment untouched", async () => {
  const p = topupPayment();
  const { tx, wallet } = settleTx(p);
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [prisma.paymentProvider, "findUnique", async () => ({ payment_credentials: [{}] })],
      [epsService, "checkTransactionStatus", async () => ({ status: "Success", totalAmount: 1 })],
    ],
    async () => {
      // noteMismatch uses prisma.adTopupPayment.updateMany — stub it directly.
      const orig = prisma.adTopupPayment.updateMany;
      (prisma.adTopupPayment as any).updateMany = async ({ data }: Row) => (Object.assign(p, data), { count: 1 });
      try {
        const r = await handleCallback("EPS", "TRAN123");
        assert.equal(r, "pending");
        assert.equal(p.status, "PENDING");
        assert.match(String(p.failureReason), /verification mismatch/);
        assert.equal(wallet.state.balance, 0);
      } finally {
        (prisma.adTopupPayment as any).updateMany = orig;
      }
    },
  );
});

test("handleCallback EPS: gateway failure marks payment FAILED", async () => {
  const p = topupPayment();
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [prisma.paymentProvider, "findUnique", async () => ({ payment_credentials: [{}] })],
      [epsService, "checkTransactionStatus", async () => ({ status: "Failed" })],
      [prisma.adTopupPayment, "updateMany", async ({ data }: Row) => (Object.assign(p, data), { count: 1 })],
    ],
    async () => {
      const r = await handleCallback("EPS", "TRAN123");
      assert.equal(r, "failed");
      assert.equal(p.status, "FAILED");
    },
  );
});

test("handleCallback PAYSTATION: success + amount match settles", async () => {
  const p = topupPayment({ gateway: "PAYSTATION" });
  const { tx, wallet } = settleTx(p);
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [prisma.paymentProvider, "findUnique", async () => ({ payment_credentials: [{}] })],
      [paystationService, "checkTransactionStatus", async () => ({ status: "success", paymentAmount: 100, trxId: "TRX9", paymentMethod: "CARD" })],
      [prismaDirect, "$transaction", async (fn: any) => fn(tx)],
      [prisma.notification, "findFirst", async () => null],
      [prisma.notification, "create", async ({ data }: Row) => data],
    ],
    async () => {
      const r = await handleCallback("PAYSTATION", "TRAN123");
      assert.equal(r, "paid");
      assert.equal(wallet.state.balance, 100);
    },
  );
});

test("handleCallback PAYSTATION: amount mismatch stays pending", async () => {
  const p = topupPayment({ gateway: "PAYSTATION" });
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [prisma.paymentProvider, "findUnique", async () => ({ payment_credentials: [{}] })],
      [paystationService, "checkTransactionStatus", async () => ({ status: "success", paymentAmount: 0.01, trxId: "TRX9" })],
      [prisma.adTopupPayment, "updateMany", async ({ data }: Row) => (Object.assign(p, data), { count: 1 })],
    ],
    async () => {
      const r = await handleCallback("PAYSTATION", "TRAN123");
      assert.equal(r, "pending");
      assert.equal(p.status, "PENDING");
    },
  );
});

test("handleCallback SSLCOMMERZ: validation mismatch stays pending (fail closed)", async () => {
  const p = topupPayment({ gateway: "SSLCOMMERZ" });
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [paymentService, "validatePayment", async () => ({ status: "VALID", tran_id: "OTHER", amount: "100.00", currency: "BDT", currency_type: "BDT", bank_tran_id: "B1" })],
      [prisma.adTopupPayment, "updateMany", async ({ data }: Row) => (Object.assign(p, data), { count: 1 })],
    ],
    async () => {
      // valId supplied → gateway validation API decides; tran_id OTHER mismatches.
      const r = await handleCallback("SSLCOMMERZ", "TRAN123", { valId: "VAL1" });
      assert.equal(r, "pending");
      assert.equal(p.status, "PENDING");
    },
  );
});

test("handleCallback SSLCOMMERZ: verified valId + matching validation settles", async () => {
  const p = topupPayment({ gateway: "SSLCOMMERZ" });
  const { tx, wallet } = settleTx(p);
  await withStubs(
    [
      [prisma.adTopupPayment, "findUnique", async () => p],
      [prisma.adPurchasePayment, "findUnique", async () => null],
      [paymentService, "validatePayment", async () => ({ status: "VALID", tran_id: "TRAN123", amount: "100.00", currency: "BDT", currency_type: "BDT", bank_tran_id: "B1" })],
      [prismaDirect, "$transaction", async (fn: any) => fn(tx)],
      [prisma.notification, "findFirst", async () => null],
      [prisma.notification, "create", async ({ data }: Row) => data],
    ],
    async () => {
      const r = await handleCallback("SSLCOMMERZ", "TRAN123", { valId: "VAL1" });
      assert.equal(r, "paid");
      assert.equal(wallet.state.balance, 100);
    },
  );
});
