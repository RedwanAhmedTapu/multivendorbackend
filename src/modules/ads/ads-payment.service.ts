// src/modules/ads/ads-payment.service.ts
//
// Advertisement payment intents: wallet top-ups (AdTopupPayment) and
// fixed-duration purchases (AdPurchasePayment). Mirrors the POS subscription
// billing pattern — the order-linked Payment model is never touched.
//
// Invariants:
//   - A payment is applied ONLY after the gateway's own API confirms it for
//     this tran_id with the stored amount (SSLCommerz validation API / EPS /
//     PayStation status check). Client redirects are never trusted.
//   - Applying is idempotent: conditional PENDING→PAID flip + unique
//     idempotencyKey on the wallet ledger / ad activation guard.
//   - Top-up settlement credits the wallet inside the same transaction.
//   - Purchase settlement marks the payment PAID; the ad:lifecycle job (or an
//     immediate attempt here) activates the AdCampaign — paid + approved only.

import { randomInt } from "node:crypto";
import { prisma, prismaDirect } from "../../config/prisma.ts";
import { paymentGatewayService } from "../../services/payment-gateway.service.ts";
import { paymentService, sslcommerzValidationMismatch } from "../../services/payment.service.ts";
import { epsService } from "../../services/eps.service.ts";
import { paystationService } from "../../services/paystation.service.ts";
import { sameAmount } from "../pos-subscription/entitlement.ts";
import { creditWalletTopup, getOrCreateWallet } from "./ads.service.ts";
import { notifyVendor } from "../../lib/notify.ts";
import { PAYMENT_ENVIRONMENT as ENVIRONMENT } from "../../config/payment-environment.ts";

// ENVIRONMENT resolved via PAYMENT_ENVIRONMENT override (see config/payment-environment.ts).
const SUPPORTED_GATEWAYS = ["SSLCOMMERZ", "EPS", "PAYSTATION"] as const;
type Gateway = (typeof SUPPORTED_GATEWAYS)[number];
export type CallbackOutcome = "paid" | "failed" | "cancelled" | "pending" | "unknown";

function httpError(status: number, message: string) {
  const e: any = new Error(message);
  e.status = status;
  return e;
}

async function credentialFor(paymentProviderId: string | null) {
  if (!paymentProviderId) return null;
  const provider = await prisma.paymentProvider.findUnique({
    where: { id: paymentProviderId },
    include: { payment_credentials: { where: { environment: ENVIRONMENT as any } } },
  });
  const credential = provider?.payment_credentials?.[0];
  return provider && credential ? { provider, credential } : null;
}

async function vendorContact(vendorId: string) {
  const v = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: { storeName: true, email: true, user: { select: { phone: true, email: true } } },
  });
  if (!v) throw httpError(404, "Vendor not found");
  return {
    name: v.storeName ?? "Vendor",
    email: v.email ?? v.user?.email ?? "vendor@example.com",
    phone: v.user?.phone ?? "01700000000",
  };
}

async function activeGateway(): Promise<{ provider: any; credential: any; gateway: Gateway }> {
  const { provider, credential } = await paymentGatewayService.getActiveProvider();
  const gateway = provider.name.toUpperCase() as Gateway;
  if (!SUPPORTED_GATEWAYS.includes(gateway)) {
    throw httpError(409, `Gateway ${provider.name} can't take advertisement payments yet`);
  }
  return { provider, credential, gateway };
}

function newTranId(gateway: Gateway, prefix: string) {
  const digits = `${Date.now()}${String(randomInt(0, 1_000_000)).padStart(6, "0")}`;
  return gateway === "EPS" ? digits : `${prefix}${digits}`;
}

async function gatewayRedirect(gateway: Gateway, provider: any, credential: any, p: {
  tranId: string; amount: string; productName: string; reference: string; callbackBase: string; customer: { name: string; email: string; phone: string };
}): Promise<string> {
  const backend = (process.env.BACKEND_URL ?? "").replace(/\/+$/, "");
  if (gateway === "SSLCOMMERZ") {
    const r = await paymentService.createExternalSslcommerzSession({
      tranId: p.tranId, amount: p.amount, productName: p.productName,
      callbackBase: p.callbackBase, customer: p.customer, reference: p.reference,
    });
    return r.gatewayPageURL;
  }
  if (gateway === "EPS") {
    const r = await epsService.initializePayment(provider as any, credential as any, {
      customerOrderId: p.reference, merchantTransactionId: p.tranId, transactionTypeId: 1, totalAmount: Number(p.amount),
      successUrl: `${backend}/api/ads-payments/eps/success`, failUrl: `${backend}/api/ads-payments/eps/fail`, cancelUrl: `${backend}/api/ads-payments/eps/cancel`,
      customerName: p.customer.name, customerEmail: p.customer.email, customerAddress: "Dhaka", customerCity: "Dhaka",
      customerState: "Dhaka", customerPostcode: "1000", customerCountry: "Bangladesh", customerPhone: p.customer.phone,
      productName: p.productName, ipAddress: "0.0.0.0",
    });
    return r.redirectUrl;
  }
  const r = await paystationService.initializePayment(provider as any, credential as any, {
    invoiceNumber: p.tranId, amount: Number(p.amount), customerName: p.customer.name,
    customerPhone: p.customer.phone, customerEmail: p.customer.email,
    callbackUrl: `${backend}/api/ads-payments/paystation/callback`, reference: p.reference, checkoutItems: p.productName,
  });
  return r.paymentUrl;
}

async function markUnpaid(table: "adTopupPayment" | "adPurchasePayment", id: string, status: "FAILED" | "CANCELLED", why: string) {
  await (prisma as any)[table].updateMany({
    where: { id, status: "PENDING" },
    data: { status, failureReason: why.slice(0, 500) },
  });
}

async function noteMismatch(table: "adTopupPayment" | "adPurchasePayment", id: string, why: string) {
  await (prisma as any)[table].updateMany({
    where: { id, status: "PENDING" },
    data: { failureReason: `verification mismatch: ${why}`.slice(0, 500) },
  });
}

// ── checkout initiation ──────────────────────────────────────────────────

export async function startTopupCheckout(vendorId: string, user: { rawId: string }, input: { amount: unknown }) {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, "Amount must be positive");
  const recentPending = await prisma.adTopupPayment.count({
    where: { vendorId, status: "PENDING", createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
  });
  if (recentPending >= 5) throw httpError(429, "Too many unfinished payment attempts — please wait a few minutes");

  const wallet = await getOrCreateWallet(vendorId);
  const { provider, credential, gateway } = await activeGateway();
  const tranId = newTranId(gateway, "ADTOP");
  const payment = await prisma.adTopupPayment.create({
    data: {
      vendorId, walletId: wallet.id, amount, currency: "BDT", gateway: gateway,
      status: "PENDING", tranId, paymentProviderId: provider.id, initiatedByUserId: user.rawId,
      idempotencyKey: `topup-${vendorId}-${tranId}`,
    },
  });
  try {
    const redirectUrl = await gatewayRedirect(gateway, provider, credential, {
      tranId, amount: amount.toFixed(2), productName: "FinixMart Ad Wallet Top-up",
      reference: payment.id, callbackBase: `${(process.env.BACKEND_URL ?? "").replace(/\/+$/, "")}/api/ads-payments/${gateway.toLowerCase()}`,
      customer: await vendorContact(vendorId),
    });
    return { tranId, redirectUrl, amount, currency: "BDT" };
  } catch (err: any) {
    await prisma.adTopupPayment.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED", failureReason: `initiation: ${String(err?.message ?? err).slice(0, 300)}` },
    });
    throw httpError(502, "The payment gateway could not start the payment. Please try again.");
  }
}

export async function startPurchaseCheckout(vendorId: string, user: { rawId: string }, adId: string) {
  const ad = await prisma.adCampaign.findFirst({
    where: { id: adId, vendorId },
    include: { package: true, purchasePayments: { where: { status: "PENDING" }, take: 1 } },
  });
  if (!ad) throw httpError(404, "Not found");
  if (ad.billingModel !== "FIXED_DURATION" || !ad.packageId || !ad.package) {
    throw httpError(400, "Ad is not a fixed-duration purchase");
  }
  if (ad.status !== "PAYMENT_PENDING") {
    throw httpError(409, `Ad is ${ad.status} — payment is only available after approval`);
  }
  if (ad.purchasePayments[0]) {
    // Resume the pending attempt — return its tranId's stored redirect if known.
    const p = ad.purchasePayments[0];
    throw httpError(409, `A payment is already pending (ref ${p.tranId ?? p.id})`);
  }

  const { provider, credential, gateway } = await activeGateway();
  const tranId = newTranId(gateway, "ADBUY");
  const amount = Number(ad.package.price);
  const payment = await prisma.adPurchasePayment.create({
    data: {
      vendorId, adCampaignId: ad.id, amount: ad.package.price, currency: "BDT", gateway,
      status: "PENDING", tranId, paymentProviderId: provider.id, initiatedByUserId: user.rawId,
      idempotencyKey: `purchase-${ad.id}-${tranId}`,
    },
  });
  try {
    const redirectUrl = await gatewayRedirect(gateway, provider, credential, {
      tranId, amount: amount.toFixed(2), productName: `FinixMart Ad — ${ad.name} (${ad.package.durationDays}d)`,
      reference: payment.id, callbackBase: `${(process.env.BACKEND_URL ?? "").replace(/\/+$/, "")}/api/ads-payments/${gateway.toLowerCase()}`,
      customer: await vendorContact(vendorId),
    });
    return { tranId, redirectUrl, amount, currency: "BDT", adId: ad.id };
  } catch (err: any) {
    await prisma.adPurchasePayment.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED", failureReason: `initiation: ${String(err?.message ?? err).slice(0, 300)}` },
    });
    throw httpError(502, "The payment gateway could not start the payment. Please try again.");
  }
}

// ── verified callbacks ───────────────────────────────────────────────────

async function findPayment(tranId: string) {
  const topup = await prisma.adTopupPayment.findUnique({ where: { tranId } });
  if (topup) return { kind: "topup" as const, payment: topup };
  const purchase = await prisma.adPurchasePayment.findUnique({ where: { tranId } });
  if (purchase) return { kind: "purchase" as const, payment: purchase };
  return null;
}

/** Every callback lands here. The posted status is only a claim — the
 *  gateway's own API decides, exactly like POS subscription billing. */
export async function handleCallback(gateway: string, tranIdRaw: unknown, opts: { valId?: unknown } = {}): Promise<CallbackOutcome> {
  const tranId = typeof tranIdRaw === "string" ? tranIdRaw.trim() : "";
  if (!tranId || tranId.length > 64) return "unknown";
  const found = await findPayment(tranId);
  if (!found) return "unknown";
  const { kind, payment } = found;
  const table = kind === "topup" ? "adTopupPayment" : "adPurchasePayment";
  if ((payment as any).gateway !== gateway) return "unknown";
  if (payment.status === "PAID") return "paid";
  const amount = Number(payment.amount).toFixed(2);

  if (gateway === "SSLCOMMERZ") {
    let valId = typeof opts.valId === "string" && opts.valId ? opts.valId : null;
    if (!valId) {
      const outcome = await paymentService.verifiedSslcommerzOutcome(tranId);
      if (outcome.kind === "PAID") valId = outcome.valId;
      else if (outcome.kind === "FAILED" || outcome.kind === "CANCELLED") {
        await markUnpaid(table, payment.id, outcome.kind, "Confirmed by SSLCommerz");
        return outcome.kind === "FAILED" ? "failed" : "cancelled";
      } else return "pending";
    }
    let validation: any;
    try { validation = await paymentService.validatePayment(valId); } catch { return "pending"; }
    const mismatch = sslcommerzValidationMismatch(validation, { tranId, amount });
    if (mismatch) { await noteMismatch(table, payment.id, mismatch); return "pending"; }
    return applyPaid(kind, tranId, String(validation.bank_tran_id ?? valId), { gateway, val_id: valId, amount: validation.amount, currency: validation.currency });
  }

  const creds = await credentialFor((payment as any).paymentProviderId);
  if (!creds) return "pending";

  if (gateway === "EPS") {
    let r;
    try { r = await epsService.checkTransactionStatus(creds.provider as any, creds.credential as any, tranId); }
    catch { return "pending"; }
    if (r.status === "Success") {
      if (!sameAmount(r.totalAmount, amount)) { await noteMismatch(table, payment.id, `amount ${r.totalAmount} does not match ${amount}`); return "pending"; }
      return applyPaid(kind, tranId, null, { gateway, status: r.status, amount: r.totalAmount });
    }
    if (r.status === "Failed" || r.status === "Cancelled") {
      await markUnpaid(table, payment.id, r.status === "Failed" ? "FAILED" : "CANCELLED", `EPS: ${r.status}`);
      return r.status === "Failed" ? "failed" : "cancelled";
    }
    return "pending";
  }

  // PAYSTATION
  let r;
  try { r = await paystationService.checkTransactionStatus(creds.provider as any, creds.credential as any, tranId); }
  catch { return "pending"; }
  if (r.status === "success") {
    if (!sameAmount(r.paymentAmount, amount)) { await noteMismatch(table, payment.id, `amount ${r.paymentAmount} does not match ${amount}`); return "pending"; }
    return applyPaid(kind, tranId, r.trxId, { gateway, status: r.status, amount: r.paymentAmount, method: r.paymentMethod });
  }
  if (r.status === "failed") { await markUnpaid(table, payment.id, "FAILED", "PayStation: failed"); return "failed"; }
  return "pending";
}

/** Idempotent settlement: conditional PENDING→PAID, then the kind-specific
 *  effect inside the same transaction. */
async function applyPaid(kind: "topup" | "purchase", tranId: string, gatewayRef: string | null, verification: Record<string, unknown>): Promise<CallbackOutcome> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const outcome = await applyPaidOnce(kind, tranId, gatewayRef, verification);
    if (outcome !== "conflict") return outcome;
  }
  return "pending";
}

async function applyPaidOnce(kind: "topup" | "purchase", tranId: string, gatewayRef: string | null, verification: Record<string, unknown>): Promise<CallbackOutcome | "conflict"> {
  try {
    return await prismaDirect.$transaction(async (tx: any) => {
      const table = kind === "topup" ? "adTopupPayment" : "adPurchasePayment";
      const p = await tx[table].findUnique({ where: { tranId } });
      if (!p) return "unknown" as const;
      if (p.status === "PAID") return "paid" as const;
      const now = new Date();
      const flipped = await tx[table].updateMany({
        where: { id: p.id, status: { in: ["PENDING", "FAILED", "CANCELLED"] } },
        data: { status: "PAID", paidAt: now, verifiedAt: now, appliedAt: now, gatewayRef, verification: verification as any, failureReason: null },
      });
      if (flipped.count !== 1) return "paid" as const;

      if (kind === "topup") {
        const credit = await creditWalletTopup(tx, {
          vendorId: p.vendorId, amount: p.amount,
          idempotencyKey: `topup-credit-${p.id}`, topupPaymentId: p.id,
        });
        if (!credit.credited) return "paid" as const; // ledger dedupe — money recorded, no double credit
      } else {
        // Purchase: payment is verified. Activation happens via the lifecycle
        // job / immediate guarded flip — paid + still PAYMENT_PENDING only.
        await maybeActivateAd(tx, p.adCampaignId, now);
      }
      return "paid" as const;
    });
  } catch (e: any) {
    if (e?.code === "P2002") return "conflict";
    throw e;
  }
}

/** Activate a fixed-duration ad when its verified payment exists. Guarded on
 *  PAYMENT_PENDING so approval+payment are both required and retries are safe. */
async function maybeActivateAd(tx: any, adCampaignId: string, now: Date) {
  const ad = await tx.adCampaign.findUnique({ where: { id: adCampaignId }, include: { package: true } });
  if (!ad || ad.status !== "PAYMENT_PENDING" || ad.billingModel !== "FIXED_DURATION") return;
  const paid = await tx.adPurchasePayment.findFirst({ where: { adCampaignId, status: "PAID" }, orderBy: { paidAt: "desc" } });
  if (!paid) return;
  const durationDays = ad.package?.durationDays ?? 0;
  const endAt = durationDays > 0 ? new Date(now.getTime() + durationDays * 86400000) : ad.endAt;
  const res = await tx.adCampaign.updateMany({
    where: { id: ad.id, status: "PAYMENT_PENDING" },
    data: { status: "ACTIVE", paidAt: paid.paidAt ?? now, startAt: now, endAt },
  });
  if (res.count === 1) {
    notifyVendor(ad.vendorId, {
      type: "PROMOTION", title: "Advertisement activated",
      message: `${ad.name} is now live.`, actionUrl: "/vendor-dashboard/advertisements",
      dedupeKey: `ad-live-${ad.id}`,
    }).catch(() => {});
  }
}
