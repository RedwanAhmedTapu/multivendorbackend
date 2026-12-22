// src/modules/vendor-storage/storage-purchase.service.ts
//
// Storage plan purchases: checkout through the platform's active payment
// gateway, verified settlement, quota grant. Mirrors the ads-payment pattern
// (AdTopupPayment) — the order-linked Payment model is never touched.
//
// Invariants:
//   - Plans are configuration (PlatformSettings "storage.plans" JSON), never
//     hardcoded in routes; a missing/invalid setting falls back to the
//     built-in defaults below.
//   - Quota is granted ONLY after the gateway's own API confirms the payment
//     for this tran_id with the stored amount. Client redirects are never
//     trusted; applying is idempotent (conditional PENDING→PAID + unique
//     idempotencyKey).
//   - The grant and the PAID flip happen in the SAME transaction.

import { randomInt } from "node:crypto";
import { prisma, prismaDirect } from "../../config/prisma.ts";
import { paymentGatewayService } from "../../services/payment-gateway.service.ts";
import { paymentService, sslcommerzValidationMismatch } from "../../services/payment.service.ts";
import { epsService } from "../../services/eps.service.ts";
import { paystationService } from "../../services/paystation.service.ts";
import { sameAmount } from "../pos-subscription/entitlement.ts";
import { R2_CONFIG } from "../../lib/cloudflare-r2.ts";
import { PAYMENT_ENVIRONMENT as ENVIRONMENT } from "../../config/payment-environment.ts";

// ENVIRONMENT resolved via PAYMENT_ENVIRONMENT override (see config/payment-environment.ts).
const SUPPORTED_GATEWAYS = ["SSLCOMMERZ", "EPS", "PAYSTATION"] as const;
type Gateway = (typeof SUPPORTED_GATEWAYS)[number];
export type StorageCallbackOutcome = "paid" | "failed" | "cancelled" | "pending" | "unknown";

const PLANS_SETTING_KEY = "storage.plans";

export interface StoragePlan {
  key: string;
  name: string;
  gb: number;
  /** Two-decimal string, e.g. "1000.00". */
  price: string;
  description?: string | null;
  features?: string[];
  popular?: boolean;
}

/** Built-in fallback — admins override via PlatformSettings "storage.plans". */
const DEFAULT_PLANS: StoragePlan[] = [
  { key: "storage_10gb", name: "10 GB", gb: 10, price: "500.00", description: "Extra room for product images", features: ["Priority support"] },
  { key: "storage_25gb", name: "25 GB", gb: 25, price: "1000.00", description: "Best for growing catalogs", features: ["Priority support"], popular: true },
  { key: "storage_50gb", name: "50 GB", gb: 50, price: "1800.00", description: "For high-volume sellers", features: ["Priority support", "Faster sync"] },
  { key: "storage_100gb", name: "100 GB", gb: 100, price: "3000.00", description: "Heavy media and document storage", features: ["Priority support", "Faster sync"] },
];

function httpError(status: number, message: string) {
  const e: any = new Error(message);
  e.status = status;
  return e;
}

/** Plans from PlatformSettings, validated; falls back to DEFAULT_PLANS. */
export async function listStoragePlans(): Promise<StoragePlan[]> {
  const row = await prisma.platformSettings.findUnique({ where: { key: PLANS_SETTING_KEY } });
  const raw = row?.value;
  if (!raw) return DEFAULT_PLANS;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_PLANS;
    const plans: StoragePlan[] = [];
    for (const p of parsed) {
      const gb = Number(p?.gb);
      const price = Number(p?.price);
      const key = typeof p?.key === "string" ? p.key.trim() : "";
      const name = typeof p?.name === "string" ? p.name.trim() : "";
      if (!key || !name || !Number.isInteger(gb) || gb <= 0 || gb > 10_000) continue;
      if (!Number.isFinite(price) || price <= 0) continue;
      plans.push({
        key, name, gb, price: price.toFixed(2),
        description: typeof p?.description === "string" ? p.description : null,
        features: Array.isArray(p?.features) ? p.features.filter((f: any) => typeof f === "string").slice(0, 8) : [],
        popular: p?.popular === true,
      });
    }
    return plans.length ? plans : DEFAULT_PLANS;
  } catch {
    return DEFAULT_PLANS;
  }
}

async function planByKey(key: string): Promise<StoragePlan | null> {
  const plans = await listStoragePlans();
  return plans.find((p) => p.key === key) ?? null;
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
    throw httpError(409, `Gateway ${provider.name} can't take storage payments yet`);
  }
  return { provider, credential, gateway };
}

function newTranId(gateway: Gateway) {
  const digits = `${Date.now()}${String(randomInt(0, 1_000_000)).padStart(6, "0")}`;
  return gateway === "EPS" ? digits : `STOR${digits}`;
}

/** Public callback base. EPS refuses plain-http URLs; in local development
 *  its demo account only whitelists the Next dev server, so callbacks are
 *  proxied through it (next.config.ts rewrite, development only). */
function callbackBaseFor(gateway: Gateway): string {
  const backend = (process.env.BACKEND_URL ?? "").replace(/\/+$/, "");
  if (!backend) throw httpError(503, "Payments are not configured");
  if (gateway !== "EPS" || backend.startsWith("https://")) return `${backend}/api/storage-payments/${gateway.toLowerCase()}`;
  const front = (process.env.FRONTEND_URL ?? "").replace(/\/+$/, "");
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(front)) return `${front}/api/storage-payments/${gateway.toLowerCase()}`;
  throw httpError(503, "EPS only accepts https payment callback URLs — set BACKEND_URL to a public https address.");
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
      successUrl: `${backend}/api/storage-payments/eps/success`, failUrl: `${backend}/api/storage-payments/eps/fail`, cancelUrl: `${backend}/api/storage-payments/eps/cancel`,
      customerName: p.customer.name, customerEmail: p.customer.email, customerAddress: "Dhaka", customerCity: "Dhaka",
      customerState: "Dhaka", customerPostcode: "1000", customerCountry: "Bangladesh", customerPhone: p.customer.phone,
      productName: p.productName, ipAddress: "0.0.0.0",
    });
    return r.redirectUrl;
  }
  const r = await paystationService.initializePayment(provider as any, credential as any, {
    invoiceNumber: p.tranId, amount: Number(p.amount), customerName: p.customer.name,
    customerPhone: p.customer.phone, customerEmail: p.customer.email,
    callbackUrl: `${backend}/api/storage-payments/paystation/callback`, reference: p.reference, checkoutItems: p.productName,
  });
  return r.paymentUrl;
}

export const storagePurchaseService = {
  listStoragePlans,
  storageOverview,
  startStorageCheckout,
  syncPendingPurchases,
  verifyPurchase,
};

const purchaseTable = () => (prisma as any).vendorStoragePurchase;

// ── vendor-facing ─────────────────────────────────────────────────────────

/** Plans plus the vendor's current paid quota and recent purchases. */
export async function storageOverview(vendorId: string) {
  const [plans, usage, purchases] = await Promise.all([
    listStoragePlans(),
    prisma.vendorStorageUsage.findUnique({ where: { vendorId }, select: { paidQuotaBytes: true, totalQuotaBytes: true, totalUsedBytes: true, freeQuotaBytes: true } }),
    purchaseTable().findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: {
        id: true, planKey: true, planName: true, storageGb: true, amount: true, currency: true,
        status: true, gateway: true, tranId: true, paidAt: true, createdAt: true, failureReason: true,
      },
    }),
  ]);
  const GB = 1024 ** 3;
  return {
    plans,
    usage: usage
      ? {
          freeQuotaGB: Number(usage.freeQuotaBytes) / GB,
          paidQuotaGB: Number(usage.paidQuotaBytes) / GB,
          totalQuotaGB: Number(usage.totalQuotaBytes) / GB,
          usedGB: Number(usage.totalUsedBytes) / GB,
        }
      : null,
    purchases: purchases.map((p: any) => ({ ...p, amount: String(p.amount) })),
  };
}

/** Start a storage-plan checkout. One unfinished attempt per vendor at a
 *  time; the price always comes from the stored plan, never the request. */
export async function startStorageCheckout(vendorId: string, user: { rawId: string }, input: { planKey?: unknown }) {
  const planKey = typeof input?.planKey === "string" ? input.planKey.trim() : "";
  if (!planKey) throw httpError(400, "planKey is required");
  const plan = await planByKey(planKey);
  if (!plan) throw httpError(404, "Storage plan not found");

  const pending = await purchaseTable().findFirst({
    where: { vendorId, status: "PENDING" },
    orderBy: { createdAt: "desc" },
  });
  if (pending) {
    throw httpError(409, `A storage payment is already pending (ref ${pending.tranId}). Finish it or wait for it to expire before trying again.`);
  }
  const recentCount = await purchaseTable().count({
    where: { vendorId, status: "PENDING", createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
  });
  if (recentCount >= 5) throw httpError(429, "Too many unfinished payment attempts — please wait a few minutes");

  const { provider, credential, gateway } = await activeGateway();
  const tranId = newTranId(gateway);
  const payment = await purchaseTable().create({
    data: {
      vendorId, planKey: plan.key, planName: plan.name, storageGb: plan.gb,
      amount: plan.price, currency: "BDT", gateway,
      status: "PENDING", tranId, paymentProviderId: provider.id, initiatedByUserId: user.rawId,
      idempotencyKey: `storage-${vendorId}-${tranId}`,
    },
  });
  try {
    const redirectUrl = await gatewayRedirect(gateway, provider, credential, {
      tranId, amount: Number(plan.price).toFixed(2), productName: `FinixMart Storage — ${plan.name}`,
      reference: payment.id, callbackBase: callbackBaseFor(gateway),
      customer: await vendorContact(vendorId),
    });
    return { tranId, redirectUrl, plan, currency: "BDT" };
  } catch (err: any) {
    await purchaseTable().updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED", failureReason: `initiation: ${String(err?.message ?? err).slice(0, 300)}` },
    });
    throw httpError(502, "The payment gateway could not start the payment. Please try again.");
  }
}

/** Re-check the vendor's unfinished purchases with the gateway (the "I paid
 *  but the redirect failed" path). Applies any that verify as PAID. */
export async function syncPendingPurchases(vendorId: string) {
  const pending = await purchaseTable().findMany({
    where: { vendorId, status: "PENDING" },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
  let applied = 0;
  let checked = 0;
  for (const p of pending) {
    const outcome = await verifyPurchase(String(p.gateway).toLowerCase(), p.tranId);
    checked += 1;
    if (outcome === "paid") applied += 1;
  }
  return { checked, applied };
}

// ── verified callbacks ────────────────────────────────────────────────────

/** Every callback lands here. The posted status is only a claim — the
 *  gateway's own API decides (same rule as ads/POS subscription billing). */
export async function verifyPurchase(gateway: string, tranIdRaw: unknown, opts: { valId?: unknown } = {}): Promise<StorageCallbackOutcome> {
  const tranId = typeof tranIdRaw === "string" ? tranIdRaw.trim() : "";
  if (!tranId || tranId.length > 64) return "unknown";
  const payment = await purchaseTable().findUnique({ where: { tranId } });
  if (!payment) return "unknown";
  if (String(payment.gateway).toLowerCase() !== gateway.toLowerCase()) return "unknown";
  if (payment.status === "PAID") return "paid";
  const amount = Number(payment.amount).toFixed(2);

  const markUnpaid = async (status: "FAILED" | "CANCELLED", why: string) => {
    await purchaseTable().updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status, failureReason: why.slice(0, 500) },
    });
  };
  const noteMismatch = async (why: string) => {
    await purchaseTable().updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { failureReason: `verification mismatch: ${why}`.slice(0, 500) },
    });
  };

  if (gateway === "sslcommerz") {
    let valId = typeof opts.valId === "string" && opts.valId ? opts.valId : null;
    if (!valId) {
      const outcome = await paymentService.verifiedSslcommerzOutcome(tranId);
      if (outcome.kind === "PAID") valId = outcome.valId;
      else if (outcome.kind === "FAILED" || outcome.kind === "CANCELLED") {
        await markUnpaid(outcome.kind, "Confirmed by SSLCommerz");
        return outcome.kind === "FAILED" ? "failed" : "cancelled";
      } else return "pending";
    }
    let validation: any;
    try { validation = await paymentService.validatePayment(valId); } catch { return "pending"; }
    const mismatch = sslcommerzValidationMismatch(validation, { tranId, amount });
    if (mismatch) { await noteMismatch(mismatch); return "pending"; }
    return applyPaid(tranId, String(validation.bank_tran_id ?? valId), { gateway: "SSLCOMMERZ", val_id: valId, amount: validation.amount, currency: validation.currency });
  }

  const creds = await credentialFor(payment.paymentProviderId);
  if (!creds) return "pending";

  if (gateway === "eps") {
    let r;
    try { r = await epsService.checkTransactionStatus(creds.provider as any, creds.credential as any, tranId); }
    catch { return "pending"; }
    if (r.status === "Success") {
      if (!sameAmount(r.totalAmount, amount)) { await noteMismatch(`amount ${r.totalAmount} does not match ${amount}`); return "pending"; }
      return applyPaid(tranId, null, { gateway: "EPS", status: r.status, amount: r.totalAmount });
    }
    if (r.status === "Failed" || r.status === "Cancelled") {
      await markUnpaid(r.status === "Failed" ? "FAILED" : "CANCELLED", `EPS: ${r.status}`);
      return r.status === "Failed" ? "failed" : "cancelled";
    }
    return "pending";
  }

  if (gateway === "paystation") {
    let r;
    try { r = await paystationService.checkTransactionStatus(creds.provider as any, creds.credential as any, tranId); }
    catch { return "pending"; }
    if (r.status === "success") {
      if (!sameAmount(r.paymentAmount, amount)) { await noteMismatch(`amount ${r.paymentAmount} does not match ${amount}`); return "pending"; }
      return applyPaid(tranId, r.trxId, { gateway: "PAYSTATION", status: r.status, amount: r.paymentAmount, method: r.paymentMethod });
    }
    if (r.status === "failed") { await markUnpaid("FAILED", "PayStation: failed"); return "failed"; }
    return "pending";
  }
  return "unknown";
}

/** Idempotent settlement: conditional PENDING→PAID, then the quota grant in
 *  the same transaction. Retries on unique-key races. */
async function applyPaid(tranId: string, gatewayRef: string | null, verification: Record<string, unknown>): Promise<StorageCallbackOutcome> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const outcome = await applyPaidOnce(tranId, gatewayRef, verification);
    if (outcome !== "conflict") return outcome;
  }
  return "pending";
}

async function applyPaidOnce(tranId: string, gatewayRef: string | null, verification: Record<string, unknown>): Promise<StorageCallbackOutcome | "conflict"> {
  try {
    return await prismaDirect.$transaction(async (tx: any) => {
      const p = await tx.vendorStoragePurchase.findUnique({ where: { tranId } });
      if (!p) return "unknown" as const;
      if (p.status === "PAID") return "paid" as const;
      const now = new Date();
      const flipped = await tx.vendorStoragePurchase.updateMany({
        where: { id: p.id, status: "PENDING" },
        data: { status: "PAID", paidAt: now, verifiedAt: now, appliedAt: now, gatewayRef, verification: verification as any, failureReason: null },
      });
      if (flipped.count !== 1) return "paid" as const;

      const bytes = BigInt(p.storageGb) * 1024n * 1024n * 1024n;
      const freeBytes = BigInt(R2_CONFIG.freeQuotaGB) * 1024n * 1024n * 1024n;
      // Upsert: a vendor who never hit the quota path may have no usage row.
      await tx.vendorStorageUsage.upsert({
        where: { vendorId: p.vendorId },
        update: { paidQuotaBytes: { increment: bytes }, totalQuotaBytes: { increment: bytes } },
        create: {
          vendorId: p.vendorId,
          paidQuotaBytes: bytes,
          totalQuotaBytes: freeBytes + bytes,
          freeQuotaBytes: freeBytes,
        },
      });
      return "paid" as const;
    });
  } catch (e: any) {
    if (e?.code === "P2002") return "conflict";
    throw e;
  }
}
