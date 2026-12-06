// tests/payment-callback-resolve.test.ts
//
// Gateway callback resilience (the "paid at the gateway but FinixMart showed
// Failed" fix):
//   - resolveCallbackTransactionId maps whatever param names/casing a gateway
//     redirect actually carries back to OUR transaction id — including EPS's
//     own UUID TransactionId via meta.epsTransactionId;
//   - reverifyPendingGatewayPayment re-checks a still-PENDING EPS/PayStation
//     payment against the gateway, throttled per payment, never for
//     SSLCommerz (its validation needs the callback's val_id);
//   - the customer result endpoint triggers that reverify while PENDING.
// DB-free; run: npx tsx --test tests/payment-callback-resolve.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { paymentGatewayService, paymentGatewayDb } = await import("../src/services/payment-gateway.service.ts");
const { paymentService } = await import("../src/services/payment.service.ts");
const { PaymentController } = await import("../src/controllers/payment.controller.ts");

type Row = Record<string, any>;
function stubber() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  return { set, restore: () => restores.reverse().forEach((r) => r()) };
}
function fakeRes() {
  const res: any = { statusCode: 200, body: undefined, headers: {} as Row };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  res.set = (k: string, v: string) => ((res.headers[k.toLowerCase()] = v), res);
  res.setHeader = (k: string, v: string) => ((res.headers[k.toLowerCase()] = v), res);
  return res;
}

// ── resolveCallbackTransactionId ────────────────────────────────────────────

test("callback id resolution: our key names win, case-insensitive; unknown → null", async () => {
  const s = stubber();
  s.set(paymentGatewayDb.payment, "findFirst", async () => assert.fail("no DB lookup needed for direct ids"));
  try {
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ tran_id: "TXN1", val_id: "V" }), "TXN1");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ merchantTransactionId: "M1" }), "M1");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ MERCHANTTRANSACTIONID: "M2" }), "M2", "case-insensitive");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ invoice_number: "INV1" }), "INV1");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ InvoiceNumber: "INV2" }), "INV2");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ status: "success" }), null);
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({}), null);
  } finally {
    s.restore();
  }
});

test("callback id resolution: EPS's own UUID TransactionId resolves via meta.epsTransactionId", async () => {
  const s = stubber();
  const seen: Row[] = [];
  s.set(paymentGatewayDb.payment, "findFirst", async (a: Row) => {
    seen.push(a);
    return a.where.meta.path[0] === "epsTransactionId" && a.where.meta.equals === "a3cf901d-7998-44bd-aa76-94a5215f600e"
      ? { id: "PAY1", meta: { merchantTransactionId: "179638530500464", epsTransactionId: "a3cf901d-7998-44bd-aa76-94a5215f600e" } }
      : null;
  });
  try {
    const id = await paymentGatewayService.resolveCallbackTransactionId({ TransactionId: "a3cf901d-7998-44bd-aa76-94a5215f600e", status: "success" });
    assert.equal(id, "179638530500464");
    assert.equal(await paymentGatewayService.resolveCallbackTransactionId({ TransactionId: "00000000-0000-0000-0000-000000000000" }), null, "unknown EPS id → null");
  } finally {
    s.restore();
  }
});

// ── reverifyPendingGatewayPayment ───────────────────────────────────────────

const PENDING_EPS = {
  id: "PAY1", method: "EPS", status: "PENDING", amount: 100,
  meta: { type: "order_payment", merchantTransactionId: "M1" },
};

test("reverify: a PENDING EPS payment is re-checked once per throttle window", async () => {
  const s = stubber();
  const verified: string[] = [];
  s.set(paymentGatewayDb.payment, "findFirst", async () => PENDING_EPS);
  s.set(paymentGatewayDb.payment, "update", async (a: Row) => {
    PENDING_EPS.meta = a.data.meta;
    return PENDING_EPS;
  });
  s.set(paymentGatewayService, "verifyAndConfirmByTransactionId", async (id: string) => (verified.push(id), PENDING_EPS));
  try {
    await paymentGatewayService.reverifyPendingGatewayPayment("M1");
    await paymentGatewayService.reverifyPendingGatewayPayment("M1"); // inside the 20s throttle → skipped
    assert.deepEqual(verified, ["M1"], "gateway hit once, second poll throttled");
    assert.ok(PENDING_EPS.meta.gatewayRecheckAt, "throttle stamp written");
  } finally {
    s.restore();
  }
});

test("reverify: non-PENDING or unknown payments are never re-queried", async () => {
  const s = stubber();
  const rows: Row[] = [
    { id: "PAY2", method: "EPS", status: "PAID", meta: { merchantTransactionId: "M2" } },
    null,
  ];
  s.set(paymentGatewayDb.payment, "findFirst", async () => rows.shift() ?? null);
  s.set(paymentGatewayService, "verifyAndConfirmByTransactionId", async () => assert.fail("must not verify"));
  try {
    await paymentGatewayService.reverifyPendingGatewayPayment("M2"); // PAID → skip
    await paymentGatewayService.reverifyPendingGatewayPayment("UNKNOWN"); // not found → skip
  } finally {
    s.restore();
  }
});

// ── result endpoint triggers the reverify while PENDING ─────────────────────

test("getPaymentResult: PENDING EPS payment triggers a throttled gateway reverify, then re-reads state", async () => {
  const s = stubber();
  const reverified: string[] = [];
  let reads = 0;
  s.set(paymentService, "getCustomerPaymentResult", async () => {
    reads += 1;
    return reads === 1
      ? { transactionId: "M1", state: "PENDING", purpose: "order_payment", holdReason: null, unappliedReason: null, gatewayReport: null, amount: "100", method: "EPS", paidAt: null, order: { id: "O1", orderNumber: "ORD-1", status: "PENDING" } }
      : { transactionId: "M1", state: "CONFIRMED", purpose: "order_payment", holdReason: null, unappliedReason: null, gatewayReport: null, amount: "100", method: "EPS", paidAt: new Date(), order: { id: "O1", orderNumber: "ORD-1", status: "CONFIRMED" } };
  });
  s.set(paymentGatewayService, "reverifyPendingGatewayPayment", async (id: string) => (reverified.push(id), undefined));
  try {
    const res = fakeRes();
    await PaymentController.getPaymentResult({ user: { rawId: "U1" }, params: { transactionId: "M1" } } as any, res);
    assert.deepEqual(reverified, ["M1"]);
    assert.equal(res.body.data.state, "CONFIRMED", "state re-read after reverify");
    assert.equal(reads, 2);
  } finally {
    s.restore();
  }
});

test("getPaymentResult: non-PENDING or SSLCommerz results never trigger a gateway call", async () => {
  const s = stubber();
  const reverified: string[] = [];
  s.set(paymentService, "getCustomerPaymentResult", async () => ({
    transactionId: "X", state: "CONFIRMED", purpose: "order_payment", holdReason: null,
    unappliedReason: null, gatewayReport: null, amount: "1", method: "EPS", paidAt: null,
    order: { id: "O1", orderNumber: null, status: "CONFIRMED" },
  }));
  s.set(paymentGatewayService, "reverifyPendingGatewayPayment", async (id: string) => (reverified.push(id), undefined));
  try {
    const res = fakeRes();
    await PaymentController.getPaymentResult({ user: { rawId: "U1" }, params: { transactionId: "X" } } as any, res);
    assert.deepEqual(reverified, []);
  } finally {
    s.restore();
  }
});
