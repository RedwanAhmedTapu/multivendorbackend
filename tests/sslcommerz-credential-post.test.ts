// tests/sslcommerz-credential-post.test.ts
//
// S-2/H-3: SSLCommerz credentials (store_id + store_passwd) must NEVER appear
// in a request URL or query string — access logs, proxies and error reporters
// all see URLs. Every validator call must POST the credentials in the form
// body instead.
//
// Network-free: axios.post / axios.get are stubbed and every call's URL and
// body is captured. Run with:
//   npx tsx --test tests/sslcommerz-credential-post.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SSLCOMMERZ_STORE_ID ??= "test-store-id";
process.env.SSLCOMMERZ_STORE_PASSWORD ??= "test-store-secret";

const axios = (await import("axios")).default;
const { paymentService } = await import("../src/services/payment.service.ts");
const { SSLCommerzService } = await import("../src/services/sslcommerz.service.ts");

type Captured = { method: string; url: string; body?: string };

function capture() {
  const calls: Captured[] = [];
  const restores: (() => void)[] = [];
  const set = (fn: string, impl: (...a: any[]) => Promise<any>) => {
    const orig = (axios as any)[fn];
    (axios as any)[fn] = impl;
    restores.push(() => ((axios as any)[fn] = orig));
  };
  set("post", async (url: string, body?: any) => {
    calls.push({ method: "POST", url, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { data: { status: "VALID", APIConnect: "DONE", element: [] } };
  });
  set("get", async (url: string) => {
    calls.push({ method: "GET", url });
    return { data: {} };
  });
  return { calls, restore: () => restores.forEach((r) => r()) };
}

function assertNoCredentialLeak(calls: Captured[]) {
  for (const c of calls) {
    assert.ok(!c.url.includes("store_passwd"), `${c.method} ${c.url} leaks store_passwd in URL`);
    assert.ok(!c.url.includes("test-store-secret"), `${c.method} ${c.url} leaks password in URL`);
    assert.ok(!c.url.includes("test-store-id"), `${c.method} ${c.url} leaks store_id in URL`);
    assert.ok(!c.url.includes("?"), `${c.method} ${c.url} uses a query string`);
  }
}

test("paymentService.validatePayment POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  try {
    await paymentService.validatePayment("VAL123");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /store_passwd=test-store-secret/);
    assert.match(calls[0].body ?? "", /val_id=VAL123/);
  } finally {
    restore();
  }
});

test("paymentService.queryTransactionStatus POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  try {
    await paymentService.queryTransactionStatus("TXN1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /tran_id=TXN1/);
  } finally {
    restore();
  }
});

test("paymentService.queryGatewayRefundStatus POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  try {
    await paymentService.queryGatewayRefundStatus("RFND1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /refund_trans_id=RFND1/);
  } finally {
    restore();
  }
});

test("paymentService.queryRefundStatus POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  const orig = (paymentService as any).constructor; // no-op guard
  void orig;
  // queryRefundStatus reads prisma first — stub the refund lookup.
  const { paymentServiceDb } = await import("../src/services/payment.service.ts");
  const origFind = (paymentServiceDb.refund as any).findUnique;
  (paymentServiceDb.refund as any).findUnique = async () => ({
    id: "R1",
    detail: { sslRefundRefId: "SSLREF1" },
  });
  try {
    await paymentService.queryRefundStatus("R1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /refund_ref_id=SSLREF1/);
  } finally {
    (paymentServiceDb.refund as any).findUnique = origFind;
    restore();
  }
});

test("SSLCommerzService.validatePayment POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  try {
    await SSLCommerzService.validatePayment("VAL9");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /store_passwd=test-store-secret/);
  } finally {
    restore();
  }
});

test("SSLCommerzService.queryByTransactionId POSTs credentials in the body", async () => {
  const { calls, restore } = capture();
  try {
    await SSLCommerzService.queryByTransactionId("TXN9");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assertNoCredentialLeak(calls);
    assert.match(calls[0].body ?? "", /tran_id=TXN9/);
  } finally {
    restore();
  }
});

test("no validator endpoint in either service still uses axios.get", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["src/services/payment.service.ts", "src/services/sslcommerz.service.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const getCalls = src.match(/axios\.get/g) ?? [];
    assert.equal(getCalls.length, 0, `${f} still has ${getCalls.length} axios.get call(s)`);
  }
});
