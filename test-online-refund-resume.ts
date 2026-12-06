// ONLINE refund resume/reconcile tests (fix E) — mocked gateway.
// Run: npx tsx test-online-refund-resume.ts
// Covers: gateway success + DB failure, gateway timeout, retry — proves the
// gateway is never called twice for the same refund_trans_id.
import "dotenv/config";
import axios from "axios";
import { PrismaClient } from "@prisma/client";
import { paymentService } from "./src/services/payment.service";

const prisma = new PrismaClient();
const V2 = "cmxacd4th000zo0p09u27e45k";
const CUST = "cmj72c9po0000o0ucd3proe4e";
const TS = Date.now();

// ── gateway mock state ──────────────────────────────────────────────
let gatewayHasRefund = false;          // whether gateway "already refunded"
let submitShouldTimeout = false;       // next submit throws network error
let submitCalls = 0;
let statusCalls = 0;
const GATEWAY_REF = "GW-REF-" + TS;

const origGet = axios.get;
(axios as any).get = async (url: string, cfg?: any) => {
  if (String(url).includes("merchantTransIDvalidationAPI")) {
    const params = cfg?.params ?? {};
    const isSubmit = params.refund_amount !== undefined;
    if (isSubmit) {
      submitCalls++;
      if (submitShouldTimeout) {
        submitShouldTimeout = false;
        const e: any = new Error("timeout of 0ms exceeded");
        e.code = "ECONNABORTED";
        throw e;
      }
      gatewayHasRefund = true;
      return { data: { status: "success", refund_ref_id: GATEWAY_REF } };
    }
    statusCalls++;
    if (gatewayHasRefund) {
      return { data: { status: "success", refund_ref_id: GATEWAY_REF } };
    }
    return { data: { status: "fail", errorReason: "Refund transaction does not exist" } };
  }
  return origGet(url, cfg);
};

async function makeFixture() {
  gatewayHasRefund = false;
  submitShouldTimeout = false;
  const order = await prisma.order.create({
    data: {
      orderNumber: "ORD-TEST-E-" + TS, userId: CUST, totalAmount: 1000,
      status: "DELIVERED", paymentStatus: "PAID", paymentmethod: "EPS",
    },
  });
  const vo = await prisma.vendorOrder.create({
    data: { orderId: order.id, vendorId: V2, subtotal: 1000, status: "DELIVERED" },
  });
  const payment = await prisma.payment.create({
    data: { orderId: order.id, amount: 1000, status: "PAID", method: "EPS" },
  });
  const tranId = "TEST-TRN-" + TS;
  await prisma.sSLCommerzTransaction.create({
    data: {
      tranId, paymentId: payment.id, vendorId: V2, customerId: CUST,
      status: "SUCCESS", bankTranId: "TEST-BANK-" + TS,
    },
  });
  const refund = await prisma.refund.create({
    data: { orderId: order.id, amount: 500, reason: "[TEST-E] resume", status: "APPROVED" },
  });
  await prisma.refundRecord.create({
    data: {
      refundId: refund.id, refundNumber: "RF-TEST-" + TS, sslTranId: tranId,
      vendorId: V2, customerId: CUST, refundType: "PARTIAL_REFUND",
      originalAmount: 1000, refundAmount: 500, refundReason: "[TEST-E]",
      status: "APPROVED", approvedBy: "test",
    },
  });
  return { order, vo, payment, refund, tranId };
}

async function cleanup(f: any) {
  await prisma.refundRecord.deleteMany({ where: { refund: { orderId: f.order.id } } });
  await prisma.refund.deleteMany({ where: { orderId: f.order.id } });
  await prisma.sSLCommerzTransaction.deleteMany({ where: { paymentId: f.payment.id } });
  await prisma.payment.deleteMany({ where: { orderId: f.order.id } });
  await prisma.vendorOrder.deleteMany({ where: { orderId: f.order.id } });
  await prisma.order.delete({ where: { id: f.order.id } });
}

const detail = async (refundId: string) =>
  prisma.refundRecord.findFirst({ where: { refundId }, select: { status: true, sslRefundRefId: true } });

async function scenario(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log("PASS", name); }
  catch (e: any) { console.log("FAIL", name, "-", String(e?.message ?? e).slice(0, 300)); }
}

async function main() {
  // ── S1: gateway success + DB failure → resume reconciles, no 2nd submit ──
  await scenario("S1 gateway-success + DB-failure resume", async () => {
    const f = await makeFixture();
    try {
      await paymentService.processApprovedRefund(f.refund.id).then(
        () => { throw new Error("expected finalize failure (no returns)"); },
        (e) => { if (!/not tied to any unconsumed/.test(String(e?.message))) throw e; },
      );
      let d = await detail(f.refund.id);
      if (d?.status !== "PROCESSING" || d?.sslRefundRefId) throw new Error(`bad state after fail: ${JSON.stringify(d)}`);
      if (submitCalls !== 1) throw new Error(`submit calls=${submitCalls}, expected 1`);
      // resume: status query must return the gateway ref; finalize fails again (no returns)
      await paymentService.processApprovedRefund(f.refund.id).then(
        () => { throw new Error("expected finalize failure"); },
        (e) => { if (!/not tied to any unconsumed/.test(String(e?.message))) throw e; },
      );
      d = await detail(f.refund.id);
      if (d?.sslRefundRefId !== GATEWAY_REF) throw new Error(`refId not persisted: ${JSON.stringify(d)}`);
      if (submitCalls !== 1) throw new Error(`DOUBLE SUBMIT: submit calls=${submitCalls}`);
      console.log("   submit=1 status>=1 refId persisted; gateway never re-called");
    } finally { await cleanup(f); }
  });

  // ── S2: gateway timeout → stays PROCESSING; NOT_FOUND resume resubmits once ──
  await scenario("S2 gateway timeout + NOT_FOUND resume", async () => {
    const before = submitCalls;
    const f = await makeFixture();
    try {
      submitShouldTimeout = true;
      await paymentService.processApprovedRefund(f.refund.id).then(
        () => { throw new Error("expected throw"); },
        (e) => { if (!/outcome unknown/.test(String(e?.message))) throw e; },
      );
      let d = await detail(f.refund.id);
      if (d?.status !== "PROCESSING") throw new Error(`status=${d?.status}`);
      if (submitCalls !== before + 1) throw new Error(`submit calls delta=${submitCalls - before}`);
      // resume: gateway says NOT_FOUND → resubmit once → success → finalize fails (no returns)
      await paymentService.processApprovedRefund(f.refund.id).then(
        () => { throw new Error("expected finalize failure"); },
        (e) => { if (!/not tied to any unconsumed/.test(String(e?.message))) throw e; },
      );
      if (submitCalls !== before + 2) throw new Error(`expected exactly 1 resubmit, got ${submitCalls - before}`);
      d = await detail(f.refund.id);
      if (d?.status !== "PROCESSING") throw new Error(`status=${d?.status}`);
      console.log("   timeout→PROCESSING; NOT_FOUND→1 resubmit→PROCESSING");
    } finally { await cleanup(f); }
  });

  // ── S3: refId already persisted → gateway never called at all ──
  await scenario("S3 persisted refId skips gateway", async () => {
    const before = submitCalls;
    const f = await makeFixture();
    try {
      await prisma.refundRecord.update({
        where: { refundId: f.refund.id },
        data: { status: "PROCESSING", sslRefundRefId: "PRE-EXISTING-REF", sslRefundStatus: "success" },
      });
      await paymentService.processApprovedRefund(f.refund.id).then(
        () => { throw new Error("expected finalize failure"); },
        (e) => { if (!/not tied to any unconsumed/.test(String(e?.message))) throw e; },
      );
      if (submitCalls !== before) throw new Error(`gateway called ${submitCalls - before} times`);
      const d = await detail(f.refund.id);
      if (d?.sslRefundRefId !== "PRE-EXISTING-REF") throw new Error("refId lost");
      console.log("   0 gateway calls; finalize attempted; refId intact");
    } finally { await cleanup(f); }
  });

  console.log(`totals: submit=${submitCalls} status=${statusCalls}`);
  await prisma.$disconnect();
}
main().catch(e => { console.error(String(e).slice(0, 500)); process.exit(1); });
