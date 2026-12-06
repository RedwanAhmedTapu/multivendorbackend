// src/services/pay-now.service.ts
//
// Customer "Pay Now" for a PAYMENT_PENDING online order (POST
// /api/orders/:orderId/pay-now). Returns the gateway page URL issued by the
// ACTIVE gateway (SSLCommerz / EPS / PayStation) — the same initialisation the
// checkout uses (paymentGatewayService.initiatePayment). Nothing is marked
// paid here; only the gateway's verified callback / IPN does that.
//
//   1. eligibility + stock: OrderService.payNowOrder (owner, PENDING/PENDING,
//      not COD; re-reserves released stock in one Serializable transaction);
//   2. one gateway session at a time, in three phases so NO database
//      transaction or row lock is held while the gateway's HTTP API is
//      called:
//        a. short locked validation — order lock, payable/deadline/reservation
//           re-checks and the duplicate-session window;
//        b. gateway initialisation OUTSIDE any transaction (slow external
//           HTTP — EPS/SSLCommerz timeouts must not pin a DB connection);
//        c. short locked re-check — if another session slipped in while (b)
//           was in flight (e.g. a second app instance), the session just
//           opened is abandoned (payment FAILED) and 409 is returned.
//      An in-process single-flight map additionally serialises concurrent
//      calls for the same order inside this instance.
//
// Phase (a)/(c) use FOR NO KEY UPDATE: they queue concurrent callers without
// blocking the gateway initialiser's own inserts (FK checks take FOR KEY
// SHARE on the order).
// Separate module: order.service ↔ payment services would otherwise import
// each other.

import { OrderService, orderServiceDb, payNowEligible } from "./order.service.ts";
import { paymentGatewayService } from "./payment-gateway.service.ts";
import { isReservationIntact } from "./order-reservation.ts";

/** A gateway session opened less than this long ago blocks a new one. */
export const PAY_NOW_SESSION_WINDOW_MS = 5 * 60 * 1000;
const LOCK_TX_TIMEOUT_MS = 45_000;

export const payNowDeps = {
  db: orderServiceDb as any,
  reserve: (userId: string, orderId: string) => new OrderService().payNowOrder(userId, orderId),
  initiate: (p: { orderId: string; userId: string; gatewayCode: string }) => paymentGatewayService.initiatePayment(p),
  now: () => Date.now(),
};

export type PayNowErrorCode =
  | "NOT_FOUND"
  | "NOT_PAYABLE"
  | "COD_ORDER"
  | "PAYMENT_IN_PROGRESS"
  | "PAYMENT_EXPIRED"
  | "STOCK_UNAVAILABLE"
  | "RESERVATION_CHANGED"
  | "GATEWAY_ERROR"
  | "GATEWAY_NOT_CONFIGURED";

export class PayNowError extends Error {
  // Strip-only safe: explicit fields instead of constructor parameter properties
  // (Node's native TypeScript loader rejects `constructor(public readonly x)`).
  public readonly statusCode: number;
  public readonly code: PayNowErrorCode;
  public readonly retryAfterSeconds?: number;
  constructor(
    statusCode: number,
    code: PayNowErrorCode,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.name = "PayNowError";
  }
}

/**
 * Is this payment row an open gateway session for the order total (not the
 * checkout placeholder, not a delivery fee)? A session the gateway already
 * reported as failed / cancelled (Phase 5 gatewayReport — unverified, so the
 * row stays PENDING) does not block a retry.
 */
export function isOrderGatewaySession(p: { status: string; meta?: unknown }): boolean {
  return p.status === "PENDING" && (p.meta as any)?.type === "order_payment" && !(p.meta as any)?.gatewayReport;
}

function mapReserveError(e: any): never {
  const msg = String(e?.message ?? "");
  if (/not found/i.test(msg)) throw new PayNowError(404, "NOT_FOUND", "Order not found");
  if (/COD orders/.test(msg)) throw new PayNowError(400, "COD_ORDER", "Cash on delivery orders are paid to the courier on delivery.");
  if (/PAYMENT_PENDING/.test(msg)) throw new PayNowError(409, "NOT_PAYABLE", "This order is no longer awaiting payment.");
  if (/^PAYMENT_EXPIRED/.test(msg)) {
    throw new PayNowError(409, "PAYMENT_EXPIRED", "The payment window for this order has expired.");
  }
  if (/stock for this order is no longer available|Insufficient sellable stock/i.test(msg)) {
    throw new PayNowError(409, "STOCK_UNAVAILABLE", "Some items in this order are no longer in stock, so it can't be paid. Contact support or cancel the order.");
  }
  throw e;
}

export async function startPayNow(userId: string, orderId: string, gatewayCode = "") {
  try {
    await payNowDeps.reserve(userId, orderId);
  } catch (e) {
    mapReserveError(e);
  }
  const session = await openOrderGatewaySession({ orderId, gatewayCode, ownerId: userId, rejectCod: true, requireReservation: true, requireHttps: true });
  return { gatewayPageURL: session.gatewayPageURL, transactionId: session.transactionId };
}

/**
 * Phase 5: the ONE place a gateway session for an order's total is opened —
 * Pay Now and POST /payment/init both come through here, so the duplicate-
 * session window applies to both. Under the order row lock: re-check that the
 * order is still awaiting payment, refuse (409 PAYMENT_IN_PROGRESS) while
 * another order-payment session is younger than PAY_NOW_SESSION_WINDOW_MS,
 * optionally require the stock reservation, then initialise the active gateway.
 *   ownerId        — when set, the order must belong to this user (Pay Now);
 *                    /payment/init authorises before calling (staff allowed).
 *   rejectCod      — Pay Now never pays a COD order; /payment/init keeps its
 *                    previous rule (any order awaiting payment).
 *   requireHttps   — Pay Now refuses a non-https page URL; /payment/init
 *                    returns the gateway's URL unchanged, as before.
 * Phase 5 / Step 4: the customer identity sent to the gateway (SSLCommerz
 * value_b / customerId, PayStation optB — later RefundRecord.customerId) is
 * the ORDER's customer, read under the lock — never a caller-supplied id.
 */
/** In-process single-flight: concurrent opens for one order run one at a time
 *  in THIS instance (the DB re-check in phase (c) still covers other instances). */
const inflightOpens = new Map<string, Promise<unknown>>();

export async function openOrderGatewaySession(opts: {
  orderId: string;
  gatewayCode: string;
  ownerId: string | null;
  rejectCod: boolean;
  requireReservation: boolean;
  requireHttps: boolean;
}): Promise<{ gatewayPageURL: string; transactionId: string; sessionKey: string | null }> {
  const key = opts.orderId;
  const previous = inflightOpens.get(key) ?? Promise.resolve();
  const run = previous.then(() => openOrderGatewaySessionInner(opts));
  const tracked: Promise<unknown> = run.then(
    () => undefined,
    () => undefined,
  );
  inflightOpens.set(key, tracked);
  tracked.finally(() => {
    if (inflightOpens.get(key) === tracked) inflightOpens.delete(key);
  });
  return run as Promise<{ gatewayPageURL: string; transactionId: string; sessionKey: string | null }>;
}

/** True when the gateway error is a configuration problem (no active
 *  provider / missing credentials), not a connectivity failure — retrying
 *  won't help, so it must not be reported as "couldn't reach the gateway". */
function isGatewayConfigError(message: string): boolean {
  return /no active payment gateway|credentials? (configured|is missing|are incomplete|missing for)|credential is missing/i.test(message);
}

async function openOrderGatewaySessionInner(opts: {
  orderId: string;
  gatewayCode: string;
  ownerId: string | null;
  rejectCod: boolean;
  requireReservation: boolean;
  requireHttps: boolean;
}): Promise<{ gatewayPageURL: string; transactionId: string; sessionKey: string | null }> {
  const { orderId } = opts;
  const sessionWindowStart = () => new Date(payNowDeps.now() - PAY_NOW_SESSION_WINDOW_MS);

  // ── Phase (a): locked validation. NO external calls inside this tx. ──
  const customerId = await payNowDeps.db.$transaction(
    async (tx: any) => {
      await tx.$executeRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR NO KEY UPDATE`;
      const since = sessionWindowStart();
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          userId: true,
          status: true,
          paymentStatus: true,
          paymentmethod: true,
          paymentDeadlineAt: true,
          reservationReleasedAt: true,
          vendorOrders: {
            where: { status: { not: "CANCELLED" } },
            select: { status: true, items: { select: { allocations: { select: { id: true } } } } },
          },
          payments: {
            where: { status: "PENDING", createdAt: { gte: since } },
            select: { status: true, meta: true, createdAt: true },
            orderBy: { createdAt: "desc" },
          },
        },
      });
      if (!order || (opts.ownerId !== null && order.userId !== opts.ownerId)) throw new PayNowError(404, "NOT_FOUND", "Order not found");
      if (!order.userId) throw new PayNowError(409, "NOT_PAYABLE", "This order has no customer account to pay for it.");
      const awaitingPayment = order.status === "PENDING" && order.paymentStatus === "PENDING";
      if (opts.rejectCod ? !payNowEligible(order) : !awaitingPayment) {
        if (opts.rejectCod && order.paymentmethod === "COD") throw new PayNowError(400, "COD_ORDER", "Cash on delivery orders are paid to the courier on delivery.");
        throw new PayNowError(409, "NOT_PAYABLE", "This order is no longer awaiting payment.");
      }
      // 30-minute payment window: enforced HERE, under the order lock, so
      // neither Pay Now nor POST /payment/init can open a session for an
      // expired order — regardless of retries or a released reservation.
      // paymentDeadlineAt is NULL for COD and pre-window orders (no deadline).
      if (order.paymentDeadlineAt && new Date(order.paymentDeadlineAt).getTime() <= payNowDeps.now()) {
        throw new PayNowError(409, "PAYMENT_EXPIRED", "The payment window for this order has expired.");
      }
      const open = (order.payments as any[]).find(isOrderGatewaySession);
      if (open) {
        const retryAfterSeconds = Math.max(1, Math.ceil((new Date(open.createdAt).getTime() + PAY_NOW_SESSION_WINDOW_MS - payNowDeps.now()) / 1000));
        throw new PayNowError(
          409,
          "PAYMENT_IN_PROGRESS",
          "A payment for this order was started a moment ago. If you completed it, it will be confirmed shortly; otherwise try again in a few minutes.",
          retryAfterSeconds,
        );
      }
      // A TTL release can land between step 1 and the lock.
      if (opts.requireReservation && !isReservationIntact(order)) {
        throw new PayNowError(409, "RESERVATION_CHANGED", "The items in this order were released while we prepared your payment. Please try again.");
      }
      return order.userId as string;
    },
    { timeout: LOCK_TX_TIMEOUT_MS, maxWait: 10_000 },
  );

  // ── Phase (b): the gateway's HTTP API — outside any DB transaction. A
  //    slow/failed gateway can no longer pin a row lock or a connection.
  //    A failure here marks the payment FAILED inside the provider call, so
  //    it never becomes an "open session" and does NOT consume the window. ──
  let session: any;
  try {
    session = await payNowDeps.initiate({ orderId, userId: customerId, gatewayCode: opts.gatewayCode });
  } catch (e: any) {
    const detail = String(e?.message ?? e ?? "unknown error");
    console.error("[pay-now] gateway initialisation failed:", detail);
    if (isGatewayConfigError(detail)) {
      throw new PayNowError(503, "GATEWAY_NOT_CONFIGURED", "Online payment isn't available right now. Please try again later or choose cash on delivery.");
    }
    throw new PayNowError(502, "GATEWAY_ERROR", "We couldn't reach the payment gateway. Please try again.");
  }
  const url = typeof session?.gatewayPageURL === "string" ? session.gatewayPageURL : "";
  if (opts.requireHttps ? !/^https:\/\//i.test(url) : !url) {
    console.error("[pay-now] gateway returned no usable page URL");
    throw new PayNowError(502, "GATEWAY_ERROR", "We couldn't reach the payment gateway. Please try again.");
  }

  // ── Phase (c): short locked re-check. Another instance (or a request that
  //    slipped past the in-process single-flight) may have opened a session
  //    while the gateway call was in flight. The payment row created by OUR
  //    initiate is already committed (providers write via the global client),
  //    so it is visible here — exclude it by id and abandon ours on conflict.
  const ownPaymentId = typeof session?.payment?.id === "string" ? session.payment.id : null;
  const ownTransactionId = String(session?.transactionId ?? "");
  const conflict = await payNowDeps.db.$transaction(
    async (tx: any) => {
      await tx.$executeRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR NO KEY UPDATE`;
      const since = sessionWindowStart();
      const payments = await tx.payment.findMany({
        where: { orderId, status: "PENDING", createdAt: { gte: since } },
        select: { id: true, status: true, meta: true, createdAt: true },
      });
      const isOwn = (p: any) =>
        (ownPaymentId !== null && p.id === ownPaymentId) ||
        (ownPaymentId === null && ownTransactionId !== "" &&
          ((p.meta as any)?.merchantTransactionId === ownTransactionId ||
            (p.meta as any)?.invoiceNumber === ownTransactionId ||
            (p.meta as any)?.tranId === ownTransactionId));
      const other = (payments as any[]).find((p) => !isOwn(p) && isOrderGatewaySession(p));
      if (other) {
        const own = (payments as any[]).find(isOwn);
        // Only rewrite meta when we found our own row — never wipe it blind.
        if (own) {
          await tx.payment.update({
            where: { id: own.id },
            data: { status: "FAILED", meta: { ...((own.meta as any) ?? {}), sessionSuperseded: true } },
          });
        }
        return other;
      }
      return null;
    },
    { timeout: 10_000, maxWait: 5_000 },
  );
  if (conflict) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((new Date((conflict as any).createdAt).getTime() + PAY_NOW_SESSION_WINDOW_MS - payNowDeps.now()) / 1000),
    );
    throw new PayNowError(
      409,
      "PAYMENT_IN_PROGRESS",
      "A payment for this order was started a moment ago. If you completed it, it will be confirmed shortly; otherwise try again in a few minutes.",
      retryAfterSeconds,
    );
  }

  return { gatewayPageURL: url, transactionId: ownTransactionId, sessionKey: session.sessionKey ?? null };
}
