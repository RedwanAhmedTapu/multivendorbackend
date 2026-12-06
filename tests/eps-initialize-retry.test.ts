// tests/eps-initialize-retry.test.ts
//
// EPS's engine intermittently answers HTTP 200 with ErrorCode 500
// ("An error occured while initalizing the transaction.") for a payload that
// worked a minute earlier. A failed InitializeEPS creates nothing — no
// TransactionId comes back — so eps.service retries the SAME
// merchantTransactionId on transient failures and only gives up on
// non-transient ones (4xx, malformed response).
// DB-free: the credential's token is pre-cached so GetToken never runs, and
// axios.post is stubbed.
//   npx tsx --test tests/eps-initialize-retry.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

const { epsService } = await import("../src/services/eps.service.ts");

const provider = { sandboxBaseUrl: "https://sandbox.eps.test", productionBaseUrl: "https://eps.test" };
const credential = {
  id: "CRED1",
  username: "u",
  password: "p",
  hashKey: "k",
  storeId: "STORE1",
  merchantId: "MERCH1",
  accessToken: "cached-token",
  tokenExpiresAt: new Date(Date.now() + 60 * 60_000),
  environment: "SANDBOX" as const,
};
const order = {
  customerOrderId: "REF-1",
  merchantTransactionId: "1758000000000123456",
  transactionTypeId: 1,
  totalAmount: 500,
  successUrl: "http://localhost:3000/api/subscription-billing/eps/success",
  failUrl: "http://localhost:3000/api/subscription-billing/eps/fail",
  cancelUrl: "http://localhost:3000/api/subscription-billing/eps/cancel",
  customerName: "Vendor",
  customerEmail: "vendor@example.com",
  customerAddress: "Dhaka",
  customerCity: "Dhaka",
  customerState: "Dhaka",
  customerPostcode: "1000",
  customerCountry: "Bangladesh",
  customerPhone: "01700000000",
  productName: "FinixMart plan — pos-monthly",
  ipAddress: "0.0.0.0",
};
const OK = { TransactionId: "EPS-TXN-1", RedirectURL: "https://sandbox.eps.test/pay/EPS-TXN-1", ErrorMessage: null, ErrorCode: 0 };
const ENGINE_500 = {
  TransactionId: null,
  RedirectURL: null,
  ErrorMessage: "An error occured while initalizing the transaction.",
  ErrorCode: 500,
};

function stubPost(replies: any[]) {
  const calls: any[] = [];
  const orig = axios.post;
  axios.post = (async (url: string, body: any, cfg: any) => {
    calls.push({ url, body, cfg });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return { status: 200, data: next };
  }) as any;
  return { calls, restore: () => { axios.post = orig; } };
}

function axiosError(status: number, data: any) {
  const err: any = new Error(`Request failed with status code ${status}`);
  err.response = { status, data };
  return err;
}

test("retries a transient EPS engine 500 and succeeds with the same tranId", async () => {
  const s = stubPost([ENGINE_500, OK]);
  try {
    const out = await epsService.initializePayment(provider as any, credential as any, order);
    assert.equal(out.redirectUrl, OK.RedirectURL);
    assert.equal(out.transactionId, "EPS-TXN-1");
    assert.equal(s.calls.length, 2);
    assert.equal(s.calls[0].body.merchantTransactionId, order.merchantTransactionId);
    assert.equal(s.calls[1].body.merchantTransactionId, order.merchantTransactionId);
    assert.equal(s.calls[0].cfg.timeout, 20_000);
  } finally {
    s.restore();
  }
});

test("retries when axios itself rejects with HTTP 500", async () => {
  const s = stubPost([axiosError(500, {}), OK]);
  try {
    const out = await epsService.initializePayment(provider as any, credential as any, order);
    assert.equal(out.redirectUrl, OK.RedirectURL);
    assert.equal(s.calls.length, 2);
  } finally {
    s.restore();
  }
});

test("gives up after 3 attempts and reports the EPS error code", async () => {
  const s = stubPost([ENGINE_500, ENGINE_500, ENGINE_500, OK]);
  try {
    await assert.rejects(
      () => epsService.initializePayment(provider as any, credential as any, order),
      (e: Error) => e.message.includes("EPS InitializeEPS failed") && e.message.includes("code 500"),
    );
    assert.equal(s.calls.length, 3);
  } finally {
    s.restore();
  }
});

test("does not retry a non-transient failure", async () => {
  const s = stubPost([axiosError(401, { message: "unauthorized" })]);
  try {
    await assert.rejects(
      () => epsService.initializePayment(provider as any, credential as any, order),
      (e: Error) => e.message.includes("HTTP 401"),
    );
    assert.equal(s.calls.length, 1);
  } finally {
    s.restore();
  }
});

test("sends merchantId/storeId from the credential row and reuses the cached token", async () => {
  const s = stubPost([OK]);
  try {
    await epsService.initializePayment(provider as any, credential as any, order);
    assert.equal(s.calls[0].body.merchantId, "MERCH1");
    assert.equal(s.calls[0].body.storeId, "STORE1");
    assert.equal(s.calls[0].cfg.headers.Authorization, "Bearer cached-token");
  } finally {
    s.restore();
  }
});
