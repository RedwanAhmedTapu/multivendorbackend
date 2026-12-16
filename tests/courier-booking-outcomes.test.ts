// tests/courier-booking-outcomes.test.ts
//
// PHASE 0 follow-up (audit H1 + M1):
//   H1 — a received HTTP response does NOT prove that no shipment was created.
//        Only a confirmed business-validation rejection (400/422 with
//        structured field errors, no duplicate/merchant-reference signal) is
//        REJECTED and releases the booking slot. Timeouts, resets, 401/403/404/
//        408/409/429, 5xx, gateway pages and duplicate-reference responses are
//        UNKNOWN: the intent keeps its slot and is never retried automatically.
//   M1 — a nominally successful provider response without a usable tracking /
//        consignment id is NOT confirmed and NOT reported as success:
//        CONFIRM_FAILED (never REJECTED), slot kept, no history row, and
//        markForDelivery dispatches no stock.
//
// DB-free and network-free: Prisma delegates are in-memory stubs and the
// courier service's HTTP client is replaced, so no courier API is reachable.
// This proves classification and guarded state transitions, NOT PostgreSQL
// isolation/rollback or live provider behaviour. Run with:
//   npx tsx --test tests/courier-booking-outcomes.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import courierService, {
  courierServiceDb,
  classifyProviderBookingError,
  normalizePathaoRecipientPhone,
  validatePathaoBookingPayload,
  BOOKING_PENDING,
  BOOKING_UNKNOWN,
  BOOKING_CONFIRM_FAILED,
} from "../src/services/courier.service.ts";
import { prisma, prismaDirect } from "../src/config/prisma.ts";
import { VendorOrderService } from "../src/services/vendor.order.service.ts";
import { setActiveEnvironmentReaderForTests } from "../src/modules/courier/active-environment.ts";

// These fixtures book Steadfast, which exists only in PRODUCTION; the live
// environment now defaults to SANDBOX. Default resolution is asserted in
// courier-booking-environment.test.ts, so pin PRODUCTION for these outcome
// classification tests.
setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));

// ── helpers ─────────────────────────────────────────────────────────────────

type Row = Record<string, any>;

function matches(row: Row, where: Record<string, any> = {}): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === "OR") {
      if (!(cond as any[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const value = row[key] ?? null;
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      if ("not" in cond && (cond.not === null ? value === null : value === cond.not)) return false;
      if ("in" in cond && !cond.in.includes(value)) return false;
      continue;
    }
    if (cond === null ? value !== null : value !== cond) return false;
  }
  return true;
}

const applyUpdateMany = (rows: Row[], where: Row, data: Row) => {
  const hit = rows.filter((r) => matches(r, where));
  hit.forEach((r) => Object.assign(r, data));
  return { count: hit.length };
};

/** An Axios-shaped error. `status` undefined = no response (timeout/reset). */
function httpError(status?: number, data?: unknown, code?: string) {
  const err: any = new Error(status ? `Request failed with status code ${status}` : "socket hang up");
  err.isAxiosError = true;
  if (code) err.code = code;
  err.request = {};
  if (status !== undefined) err.response = { status, data };
  return err;
}

const VALIDATION_422 = { message: "Please fix the given errors", errors: { recipient_phone: ["The recipient phone format is invalid."] } };
const DUPLICATE_INVOICE = { message: "The given data was invalid.", errors: { invoice: ["The invoice has already been taken."] } };
const DUPLICATE_MERCHANT_ORDER = { message: "Validation failed", errors: { merchant_order_id: ["Duplicate merchant order id"] } };

const PROVIDERS = {
  Steadfast: { courierProviderId: "P_SF", courierName: "Steadfast" },
  Pathao: { courierProviderId: "P_PA", courierName: "Pathao" },
  RedX: { courierProviderId: "P_RX", courierName: "RedX" },
} as const;
type ProviderName = keyof typeof PROVIDERS;
const preselected = (name: ProviderName) => ({
  ...PROVIDERS[name],
  pricing: { ...PROVIDERS[name], deliveryCharge: 60, codCharge: 12, totalCharge: 72, estimatedDeliveryDays: 2 },
});

const intentRow = (over: Row = {}): Row => ({
  id: "INT1", orderId: "O1", vendorId: "V1", vendorOrderId: "VO1", warehouseId: "WH1", courierProviderId: "P_SF",
  merchantReference: "VO1-WH1", recipientName: "Real Recipient", recipientPhone: "01700000000", recipientAddress: "Real Address",
  deliveryLocationId: "LOC_CUST", itemDescription: "Shirt x1", itemQuantity: 1, itemWeight: 0.5, specialInstruction: null,
  codAmount: 1234, deliveryType: "STANDARD", shipmentKind: "REGULAR", status: "PENDING_PICKUP", courierStatus: BOOKING_PENDING,
  courierTrackingId: null, courierOrderId: null, consignmentId: null, returnConsignmentId: null, pickupStoreId: null,
  ...over,
});

/** In-memory booking environment; `respond` plays the provider builder (return = success, throw = failure). */
function setup(rows: Row[], respond: (name: ProviderName) => any) {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (had ? (obj[key] = orig) : delete obj[key]));
  };
  const db = courierServiceDb as any;
  const audits: Row[] = [];
  const history: Row[] = [];
  const calls: string[] = [];
  set(db.courierOrder, "findFirst", async ({ where }: any) => {
    const r = rows.find((x) => matches(x, where));
    return r ? { ...r } : null;
  });
  set(db.courierOrder, "updateMany", async ({ where, data }: any) => applyUpdateMany(rows, where, data));
  set(db.vendorWarehouse, "findFirst", async ({ where }: any) =>
    where.id === "WH1" && where.vendorId === "V1" ? { id: "WH1", locationId: "LOC_WH" } : null,
  );
  set(db.courierServicableAreas, "findFirst", async () => ({ id: "AREA", courierCityId: "1", courierZoneId: "2", courierAreaId: "3" }));
  set(db.auditLog, "create", async ({ data }: any) => {
    audits.push(data);
    return data;
  });
  set(prismaDirect as any, "$transaction", async (fn: any) => {
    const snap = rows.map((r) => ({ ...r }));
    const hl = history.length;
    try {
      return await fn({
        courierOrder: { updateMany: async ({ where, data }: any) => applyUpdateMany(rows, where, data) },
        courierTrackingHistory: { create: async ({ data }: any) => history.push(data) },
      });
    } catch (e) {
      rows.splice(0, rows.length, ...snap);
      history.splice(hl);
      throw e;
    }
  });
  set(courierService, "resolveWarehousePickup", async () => ({
    credentialId: "CRED1",
    mapping: { id: "M1", warehouseId: "WH1", vendorId: "V1", courierCredentialId: "CRED1", providerStoreId: "123", providerAreaId: "3" },
  }));
  const builder = (name: ProviderName) => async () => {
    calls.push(name);
    return respond(name);
  };
  set(courierService, "steadfastCreateOrder", builder("Steadfast"));
  set(courierService, "createPathaoOrder", builder("Pathao"));
  set(courierService, "createRedXOrder", builder("RedX"));
  return { audits, history, calls, restore: () => restores.reverse().forEach((r) => r()) };
}

const book = (name: ProviderName) =>
  courierService.createCourierOrderForVendor("O1", "V1", { intentId: "INT1", preselectedCourier: preselected(name) } as any);

async function outcomeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "SUCCESS";
  } catch (e: any) {
    return e.courierBookingOutcome ?? `untagged: ${e.message}`;
  }
}

// ── H1: the classifier ──────────────────────────────────────────────────────

test("H1 classifier: ambiguous outcomes are UNKNOWN", () => {
  const ambiguous: [string, any][] = [
    ["timeout (no response)", httpError(undefined, undefined, "ECONNABORTED")],
    ["connection reset (no response)", httpError(undefined, undefined, "ECONNRESET")],
    ["plain Error (e.g. response-parsing failure)", new Error("Unexpected token < in JSON")],
    ["408", httpError(408, { message: "Request Timeout" })],
    ["429", httpError(429, { message: "Too Many Requests" })],
    ["500", httpError(500, { message: "Server Error" })],
    ["502 gateway HTML", httpError(502, "<html><body>Bad Gateway</body></html>")],
    ["503", httpError(503, { message: "Service Unavailable" })],
    ["504", httpError(504, { message: "Gateway Timeout" })],
    ["401", httpError(401, { message: "Unauthenticated." })],
    ["403", httpError(403, { message: "Forbidden" })],
    ["404", httpError(404, { message: "Not Found" })],
    ["409", httpError(409, { message: "Conflict" })],
    ["422 HTML body", httpError(422, "<html>Unprocessable</html>")],
    ["422 message only (no structured field errors)", httpError(422, { message: "invalid" })],
    ["422 empty errors object", httpError(422, { message: "invalid", errors: {} })],
    ["422 duplicate invoice (Laravel 'already been taken')", httpError(422, DUPLICATE_INVOICE)],
    ["422 duplicate merchant_order_id", httpError(422, DUPLICATE_MERCHANT_ORDER)],
    ["400 'Duplicate' message with field errors", httpError(400, { message: "Duplicate order", errors: { phone: ["x"] } })],
    ["400 merchant_invoice_id field error", httpError(400, { errors: { merchant_invoice_id: ["must be unique"] } })],
  ];
  for (const [label, err] of ambiguous) assert.equal(classifyProviderBookingError(err), "UNKNOWN", label);
});

test("H1 classifier: confirmed business-validation rejections stay REJECTED", () => {
  assert.equal(classifyProviderBookingError(httpError(422, VALIDATION_422)), "REJECTED");
  assert.equal(
    classifyProviderBookingError(httpError(400, { message: "Validation failed", errors: { recipient_address: ["The address is required."] } })),
    "REJECTED",
  );
  assert.equal(classifyProviderBookingError(httpError(422, { errors: [{ field: "item_weight", message: "max 10" }] })), "REJECTED");
});

// ── H1: the provider builders (HTTP client stubbed — no network) ────────────

function stubHttp(post: (...a: any[]) => any) {
  const svc = courierService as any;
  const restores: (() => void)[] = [];
  const set = (key: string, value: any) => {
    const had = Object.prototype.hasOwnProperty.call(svc, key);
    const orig = svc[key];
    svc[key] = value;
    restores.push(() => (had ? (svc[key] = orig) : delete svc[key]));
  };
  set("axiosInstance", { post: async (...a: any[]) => post(...a) });
  set("getSteadfastHeaders", async () => ({ baseUrl: "https://steadfast.invalid", headers: {} }));
  set("getPlatformCourierCredentials", async () => ({
    id: "CRED1",
    bearerToken: "test-token",
    courier_providers: { productionBaseUrl: "https://provider.invalid", sandboxBaseUrl: "https://provider.invalid" },
  }));
  set("getValidPathaoToken", async () => "test-token");
  return () => restores.reverse().forEach((r) => r());
}

const builderInput = {
  // Pathao Merchant API field contracts: name 3-100, phone 11-digit BD mobile,
  // address 10-220, quantity positive int, weight 0.5-10 kg, codAmount >= 0 int.
  recipientName: "Real Recipient", recipientPhone: "01700000000", recipientAddress: "House 1, Road 2, Dhaka", itemDescription: "d", itemQuantity: 1,
  itemWeight: 1, codAmount: 100, deliveryType: "NORMAL", merchantReference: "VO1-WH1",
  pickupArea: {}, deliveryArea: { courierCityId: "1", courierZoneId: "2", courierAreaId: "3", courierAreaName: "Area" },
  warehousePickup: { mapping: { id: "M1", providerStoreId: "123", courierCredentialId: "CRED1" } },
};

async function builderOutcome(name: ProviderName, post: (...a: any[]) => any) {
  const restore = stubHttp(post);
  try {
    const svc = courierService as any;
    if (name === "Steadfast") await svc.steadfastCreateOrder("P_SF", { invoice: "VO1-WH1", recipient_name: "R", recipient_phone: "017", recipient_address: "A", cod_amount: 1 });
    if (name === "Pathao") await svc.createPathaoOrder("P_PA", builderInput);
    if (name === "RedX") await svc.createRedXOrder("P_RX", builderInput);
    return "SUCCESS";
  } catch (e: any) {
    // RedX does not tag its HTTP failures; the booking flow classifies them.
    return e.courierBookingOutcome ?? classifyProviderBookingError(e);
  } finally {
    restore();
  }
}

for (const name of ["Steadfast", "Pathao", "RedX"] as const) {
  test(`H1 builder ${name}: 5xx / 504 / timeout / 429 / duplicate reference → UNKNOWN`, async () => {
    for (const [label, err] of [
      ["503", httpError(503, { message: "Service Unavailable" })],
      ["504", httpError(504, "<html>Gateway Timeout</html>")],
      ["timeout", httpError(undefined, undefined, "ECONNABORTED")],
      ["429", httpError(429, { message: "slow down" })],
      ["duplicate", httpError(422, name === "Steadfast" ? DUPLICATE_INVOICE : DUPLICATE_MERCHANT_ORDER)],
    ] as const) {
      assert.equal(await builderOutcome(name, () => { throw err; }), "UNKNOWN", `${name} ${label}`);
    }
  });
}

test("H1 builder: a confirmed 422 validation rejection is REJECTED for Steadfast and Pathao", async () => {
  for (const name of ["Steadfast", "Pathao"] as const) {
    assert.equal(await builderOutcome(name, () => { throw httpError(422, VALIDATION_422); }), "REJECTED", name);
  }
});

test("H1 builder: RedX stays conservative — even a 422 validation response is UNKNOWN (no RedX contract evidence)", async () => {
  assert.equal(await builderOutcome("RedX", () => { throw httpError(422, VALIDATION_422); }), "UNKNOWN");
});

test("H1 builder: Steadfast HTTP 200 with a non-200 body status is UNKNOWN, not REJECTED", async () => {
  assert.equal(await builderOutcome("Steadfast", () => ({ data: { status: 400, message: "Invalid invoice" } })), "UNKNOWN");
});

// ── H1: end to end through the guarded state machine ────────────────────────

for (const [label, err] of [
  ["503", httpError(503, { message: "Service Unavailable" })],
  ["504 gateway page", httpError(504, "<html>Gateway Timeout</html>")],
  ["duplicate invoice", httpError(422, DUPLICATE_INVOICE)],
  ["untagged 500 (fallback classification)", httpError(500, { message: "boom" })],
] as const) {
  test(`H1 booking: ${label} → UNKNOWN, intent keeps its slot, no automatic retry`, async () => {
    const rows = [intentRow()];
    const env = setup(rows, () => { throw err; });
    try {
      assert.equal(await outcomeOf(book("Steadfast")), "UNKNOWN");
      assert.equal(rows[0].status, "PENDING_PICKUP", "never CANCELLED — the shipment may exist");
      assert.equal(rows[0].courierStatus, BOOKING_UNKNOWN);
      assert.equal(env.calls.length, 1, "exactly one provider call — no automatic retry");
      // A second attempt cannot re-claim the slot and never contacts the provider.
      assert.equal(await outcomeOf(book("Steadfast")), "NOT_CLAIMED");
      assert.equal(env.calls.length, 1);
    } finally {
      env.restore();
    }
  });
}

test("H1 booking: a confirmed validation rejection is REJECTED and releases the slot (CANCELLED)", async () => {
  const rows = [intentRow()];
  const err = httpError(422, VALIDATION_422);
  err.courierBookingOutcome = classifyProviderBookingError(err); // as the builders tag it
  const env = setup(rows, () => { throw err; });
  try {
    assert.equal(await outcomeOf(book("Steadfast")), "REJECTED");
    assert.equal(rows[0].status, "CANCELLED");
  } finally {
    env.restore();
  }
});

test("H1 booking: an ambiguous outcome arriving after the claim changed cannot overwrite the newer state", async () => {
  const rows = [intentRow()];
  const env = setup(rows, () => {
    rows[0].courierStatus = "Changed by another actor";
    throw httpError(503, {});
  });
  try {
    assert.equal(await outcomeOf(book("Steadfast")), "STALE");
    assert.equal(rows[0].courierStatus, "Changed by another actor");
    assert.equal(rows[0].status, "PENDING_PICKUP");
  } finally {
    env.restore();
  }
});

// ── M1: missing / empty / valid tracking ids ────────────────────────────────

const RESPONSES: Record<ProviderName, { valid: any; missing: any[] }> = {
  Steadfast: {
    valid: { consignment: { tracking_code: "SF123", consignment_id: 555 } },
    missing: [
      { consignment: { consignment_id: 555 } },
      { consignment: { tracking_code: "", consignment_id: 555 } },
      { consignment: { tracking_code: "   ", consignment_id: 555 } },
      { consignment: { tracking_code: null } },
      {},
    ],
  },
  Pathao: {
    valid: { data: { consignment_id: "DA123", merchant_order_id: "VO1-WH1" } },
    missing: [{ data: { merchant_order_id: "VO1-WH1" } }, { data: { consignment_id: "" } }, { data: null }, {}],
  },
  RedX: {
    valid: { tracking_id: "RX123" },
    missing: [{ tracking_id: null }, { tracking_id: "" }, {}],
  },
};

for (const name of ["Steadfast", "Pathao", "RedX"] as const) {
  test(`M1 ${name}: success without a usable tracking id → CONFIRM_FAILED, not confirmed, slot kept`, async () => {
    for (const response of RESPONSES[name].missing) {
      const rows = [intentRow({ courierProviderId: PROVIDERS[name].courierProviderId })];
      const env = setup(rows, () => response);
      try {
        const outcome = await outcomeOf(book(name));
        assert.equal(outcome, "CONFIRM_FAILED", `${name} ${JSON.stringify(response)}`);
        assert.equal(rows[0].status, "PENDING_PICKUP", "never REJECTED / CANCELLED");
        assert.equal(rows[0].courierTrackingId, null, "not confirmed");
        assert.equal(rows[0].courierStatus, BOOKING_CONFIRM_FAILED);
        assert.equal(env.history.length, 0, "no tracking-history row");
        const audit = env.audits.find((a) => a.action === "COURIER_CONFIRM_FAILED");
        assert.equal(audit?.newData.providerTrackingId, "(missing)");
        assert.equal(await outcomeOf(book(name)), "NOT_CLAIMED", "the slot stays blocked");
      } finally {
        env.restore();
      }
    }
  });

  test(`M1 ${name}: a valid tracking id follows the normal confirmation path`, async () => {
    const rows = [intentRow({ courierProviderId: PROVIDERS[name].courierProviderId })];
    const env = setup(rows, () => RESPONSES[name].valid);
    try {
      assert.equal(await outcomeOf(book(name)), "SUCCESS");
      assert.ok(rows[0].courierTrackingId, "confirmed with the provider's id");
      assert.equal(rows[0].courierStatus, "Order Created");
      assert.equal(env.history.length, 1);
    } finally {
      env.restore();
    }
  });
}

test("M1: a numeric provider id is stored as its string form; a missing order id is stored as null", async () => {
  const rows = [intentRow()];
  const env = setup(rows, () => ({ consignment: { tracking_code: 98765 } }));
  try {
    assert.equal(await outcomeOf(book("Steadfast")), "SUCCESS");
    assert.equal(rows[0].courierTrackingId, "98765");
    assert.equal(rows[0].courierOrderId, null);
  } finally {
    env.restore();
  }
});

// ── M1: markForDelivery dispatches no stock after CONFIRM_FAILED ────────────

test("M1 markForDelivery: missing tracking id → error, the dispatch transaction never runs", async () => {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (had ? (obj[key] = orig) : delete obj[key]));
  };
  const rows: Row[] = [];
  const env = setup(rows, () => ({ consignment: { consignment_id: 555 } })); // accepted, but no tracking_code
  restores.push(env.restore);
  const transactions: string[] = [];
  try {
    set(prisma.vendorOrder, "findUnique", async () => ({
      id: "VO1", vendorId: "V1", orderId: "O1", status: "PACKAGING", subtotal: 100, shippingCost: 60,
      order: {
        paymentmethod: "COD",
        address: { receiverFullName: "Real Recipient", phone: "01700000000", address: "Real Address", locationId: "LOC_CUST", location: {} },
        user: { name: "U", phone: "017" },
      },
      items: [
        {
          id: "I1", variantId: "VAR1", price: 100, quantity: 1,
          variant: { product: { name: "Shirt", warranty: { packageWeightValue: 0.5, packageWeightUnit: "KG" } } },
          allocations: [{ id: "A1", warehouseId: "WH1", quantity: 1, shippedQty: 0, rackId: null, rowNumber: null, shelfNumber: null }],
        },
      ],
      courierOrders: [],
    }));
    set(prisma.vendorWarehouse, "findFirst", async () => ({ id: "WH1", vendorId: "V1", locationId: "LOC_WH", location: {} }));
    set(prisma.courierOrder, "count", async () => 0);
    set(courierService, "selectBestCourier", async () => preselected("Steadfast"));
    set(prisma, "$transaction", async (fn: any) => {
      transactions.push("$transaction");
      const tx = {
        $executeRaw: async () => 0,
        courierOrder: {
          findFirst: async () => null,
          create: async ({ data }: any) => {
            transactions.push("create-intent");
            const row = { id: "INT1", courierTrackingId: null, courierOrderId: null, consignmentId: null, returnConsignmentId: null, shipmentKind: "REGULAR", ...data };
            rows.push(row);
            return row;
          },
        },
        courierOrderItem: {
          findMany: async () => [],
          createMany: async () => ({ count: 0 }),
          updateMany: async () => ({ count: 0 }),
        },
        // Anything the dispatch step would touch fails loudly.
        orderItemAllocation: new Proxy({}, { get: () => async () => assert.fail("stock dispatch must not run") }),
        vendorOrder: new Proxy({}, { get: () => async () => assert.fail("vendor order must not change") }),
        warehouseStock: new Proxy({}, { get: () => async () => assert.fail("stock must not move") }),
        productVariant: new Proxy({}, { get: () => async () => assert.fail("stock must not move") }),
      };
      return fn(tx);
    });

    const outcome = await outcomeOf(VendorOrderService.markForDelivery("VO1", "V1"));
    assert.equal(outcome, "CONFIRM_FAILED");
    assert.deepEqual(transactions, ["$transaction", "create-intent"], "one transaction (the booking intent) — no dispatch transaction");
    assert.equal(rows[0].status, "PENDING_PICKUP");
    assert.equal(rows[0].courierTrackingId, null);
    assert.equal(rows[0].courierStatus, BOOKING_CONFIRM_FAILED);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

// ── Resume: never-claimed BOOKING_PENDING intents ──────────────────────────
//
// markForDelivery used to treat ANY existing non-cancelled courier order
// without a tracking id as an UNKNOWN outcome and refuse forever — including
// intents still in BOOKING_PENDING, which the atomic claim in
// createCourierOrderForVendor proves were never sent to a provider. These
// tests pin the new contract: BOOKING_PENDING resumes under its own intent,
// every other unresolved state still blocks.

const staleIntent = (courierStatus: string, over: Row = {}): Row =>
  intentRow({
    id: "INT1",
    consignmentNo: 2,
    merchantReference: "VO1-WH1-test-c6",
    courierStatus,
    recipientName: "T", // stale fixture data — must be refreshed on resume
    recipientPhone: "1",
    recipientAddress: "a",
    ...over,
  });

function stubMarkForDeliveryVendorOrder(intent: Row | null) {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (had ? (obj[key] = orig) : delete obj[key]));
  };
  set(prisma.vendorOrder, "findUnique", async () => ({
    id: "VO1", vendorId: "V1", orderId: "O1", status: "PACKAGING", subtotal: 100, shippingCost: 60,
    order: {
      paymentmethod: "COD",
      address: { receiverFullName: "Real Recipient", phone: "01700000000", address: "Real Address", locationId: "LOC_CUST", location: {} },
      user: { name: "U", phone: "017" },
    },
    items: [
      {
        id: "I1", variantId: "VAR1", price: 100, quantity: 1,
        variant: { product: { name: "Shirt", warranty: { packageWeightValue: 0.5, packageWeightUnit: "KG" } } },
        allocations: [{ id: "A1", warehouseId: "WH1", quantity: 1, shippedQty: 0, rackId: null, rowNumber: null, shelfNumber: null }],
      },
    ],
    courierOrders: intent ? [intent] : [],
  }));
  set(prisma.vendorWarehouse, "findFirst", async () => ({ id: "WH1", vendorId: "V1", locationId: "LOC_WH", location: {} }));
  set(prisma.courierOrder, "count", async () => 2); // two prior REGULAR rows → ref suffix -3
  set(courierService, "selectBestCourier", async () => preselected("Steadfast"));
  return restores;
}

test("markForDelivery resumes a BOOKING_PENDING intent: provider called once, intent updated not recreated", async () => {
  const rows: Row[] = [staleIntent(BOOKING_PENDING)];
  const env = setup(rows, () => {
    throw httpError(422, VALIDATION_422); // definitive provider rejection → intent cancelled, error surfaces
  });
  const restores = stubMarkForDeliveryVendorOrder(rows[0]);
  const updates: Row[] = [];
  let creates = 0;
  try {
    const origTx = (prisma as any).$transaction;
    (prisma as any).$transaction = async (fn: any) =>
      fn({
        $executeRaw: async () => 0,
        courierOrder: {
          findFirst: async () => ({ consignmentNo: 2 }),
          create: async () => {
            creates += 1;
            throw new Error("must reuse the existing intent, not create a second consignment");
          },
          update: async ({ data }: any) => {
            updates.push(data);
            return { ...rows[0], ...data };
          },
          updateMany: async () => ({ count: 1 }),
        },
        courierOrderItem: {
          findMany: async () => [], // nothing held by OTHER live consignments
          deleteMany: async () => ({ count: 0 }),
          createMany: async () => ({ count: 1 }),
          updateMany: async () => ({ count: 1 }),
        },
      });
    restores.push(() => ((prisma as any).$transaction = origTx));

    await assert.rejects(
      VendorOrderService.markForDelivery("VO1", "V1"),
      (e: any) => e?.courierBookingOutcome === "REJECTED",
    );
    assert.deepEqual(env.calls, ["Steadfast"], "exactly one provider booking attempt");
    assert.equal(creates, 0, "no second CourierOrder row was created");
    assert.equal(updates.length, 1, "the existing intent was refreshed in place");
    assert.equal(updates[0].recipientName, "Real Recipient", "stale fixture recipient replaced by the real order address");
    assert.equal(updates[0].recipientAddress, "Real Address");
    assert.equal(updates[0].merchantReference, "VO1-WH1-3", "deterministic merchant reference reapplied");
    assert.equal(updates[0].courierProviderId, "P_SF");
    assert.equal(rows[0].status, "CANCELLED", "definitive rejection frees the slot for a clean retry");
  } finally {
    restores.reverse().forEach((r) => r());
    env.restore();
  }
});

test("markForDelivery resumes a never-claimed intent even when its lifecycle status is inconsistent (DELIVERED fixture)", async () => {
  // Regression: a seeded row can carry status=DELIVERED while courierStatus
  // is still BOOKING_PENDING — proof the atomic claim never ran and no
  // provider call ever happened. courierStatus alone decides resumability;
  // the resume refresh must normalize status back to PENDING_PICKUP or the
  // claim's own where-clause (status = PENDING_PICKUP) would refuse it.
  const rows: Row[] = [
    staleIntent(BOOKING_PENDING, {
      status: "DELIVERED",
      merchantReference: "VO1-WH1-test-c4",
      consignmentNo: 1,
    }),
  ];
  const env = setup(rows, () => {
    throw httpError(422, VALIDATION_422);
  });
  const restores = stubMarkForDeliveryVendorOrder(rows[0]);
  const updates: Row[] = [];
  try {
    const origTx = (prisma as any).$transaction;
    (prisma as any).$transaction = async (fn: any) =>
      fn({
        $executeRaw: async () => 0,
        courierOrder: {
          findFirst: async () => ({ consignmentNo: 1 }),
          create: async () => {
            throw new Error("must reuse the existing intent, not create a second consignment");
          },
          update: async ({ data }: any) => {
            updates.push(data);
            Object.assign(rows[0], data); // persist like the real tx so the claim sees PENDING_PICKUP
            return { ...rows[0] };
          },
          updateMany: async () => ({ count: 1 }),
        },
        courierOrderItem: {
          findMany: async () => [],
          deleteMany: async () => ({ count: 0 }),
          createMany: async () => ({ count: 1 }),
          updateMany: async () => ({ count: 1 }),
        },
      });
    restores.push(() => ((prisma as any).$transaction = origTx));

    await assert.rejects(
      VendorOrderService.markForDelivery("VO1", "V1"),
      (e: any) => e?.courierBookingOutcome === "REJECTED",
    );
    assert.deepEqual(env.calls, ["Steadfast"], "exactly one provider booking attempt");
    assert.equal(updates.length, 1, "the existing intent was refreshed in place");
    assert.equal(updates[0].status, "PENDING_PICKUP", "inconsistent DELIVERED status normalized so the claim can succeed");
    assert.equal(updates[0].merchantReference, "VO1-WH1-3", "deterministic merchant reference reapplied");
    assert.equal(rows[0].status, "CANCELLED", "provider rejection still frees the slot");
  } finally {
    restores.reverse().forEach((r) => r());
    env.restore();
  }
});

test("markForDelivery still blocks genuinely unresolved booking outcomes before any provider call", async () => {
  for (const courierStatus of [
    BOOKING_UNKNOWN,
    "Booking submitting [claim:abc]", // in-flight claim marker
    "Booking in progress", // legacy pre-Phase-0 row — may already have been sent
    BOOKING_CONFIRM_FAILED,
  ]) {
    const rows: Row[] = [staleIntent(courierStatus)];
    const env = setup(rows, () => {
      throw new Error("provider must never be called for an unresolved intent");
    });
    const restores = stubMarkForDeliveryVendorOrder(rows[0]);
    try {
      await assert.rejects(
        VendorOrderService.markForDelivery("VO1", "V1"),
        /Courier booking outcome unknown for warehouse WH1/,
        courierStatus,
      );
      assert.deepEqual(env.calls, [], `no provider call for courierStatus=${courierStatus}`);
      assert.equal(rows[0].status, "PENDING_PICKUP", "intent left untouched for reconciliation");
    } finally {
      restores.reverse().forEach((r) => r());
      env.restore();
    }
  }
});

test("markForDelivery skips a warehouse whose consignment already has a tracking id", async () => {
  const booked = staleIntent(BOOKING_PENDING, {
    courierTrackingId: "TRK-1",
    courierStatus: "Booked",
    status: "PICKED_UP",
  });
  const env = setup([], () => {
    throw new Error("provider must not be called — the warehouse is already booked");
  });
  const restores = stubMarkForDeliveryVendorOrder(booked);
  try {
    // Booking is skipped, so the flow goes straight to the stock-dispatch
    // transaction — which this minimal tx cannot satisfy. Reaching dispatch
    // at all proves no provider call happened for the booked warehouse.
    (prisma as any).$transaction = async (fn: any) =>
      fn({
        $executeRaw: async () => 0,
        vendorOrder: {
          updateMany: async () => ({ count: 1 }),
          findUniqueOrThrow: async () => ({ id: "VO1" }),
          statusEvent: { create: async () => ({}) },
        },
        orderItemAllocation: { updateMany: async () => ({ count: 1 }), findMany: async () => [] },
        warehouseStock: { findFirst: async () => null },
        stockMovement: { create: async () => ({}) },
        courierOrderItem: {
          findMany: async () => [],
          updateMany: async () => ({ count: 1 }),
        },
      });
    restores.push(() => delete (prisma as any).$transaction);

    await assert.rejects(
      VendorOrderService.markForDelivery("VO1", "V1"),
      /Stock row missing/,
      "reached stock dispatch — booking was skipped for the already-booked warehouse",
    );
    assert.deepEqual(env.calls, [], "no provider booking for an already-booked warehouse");
  } finally {
    restores.reverse().forEach((r) => r());
    env.restore();
  }
});

// ── Pathao Merchant API payload compliance (sandbox audit) ──────────────────
// Field contracts: recipient_name 3-100 chars, recipient_phone 11-digit BD
// mobile, recipient_address 10-220 chars, item_quantity positive int,
// item_weight 0.5-10 kg, amount_to_collect non-negative int (0 = prepaid).

const validPathaoPayload = {
  recipientName: "Real Recipient",
  recipientPhone: "01712345678",
  recipientAddress: "House 1, Road 2, Dhaka",
  itemQuantity: 1,
  itemWeight: 1,
  codAmount: 0,
  deliveryArea: { courierCityId: "52", courierZoneId: "156", courierAreaId: "2927" },
};

test("Pathao phone normalization: only unambiguous BD formats are accepted", () => {
  assert.equal(normalizePathaoRecipientPhone("01712345678"), "01712345678");
  assert.equal(normalizePathaoRecipientPhone("+880 1712-345678"), "01712345678");
  assert.equal(normalizePathaoRecipientPhone("8801712345678"), "01712345678");
  assert.equal(normalizePathaoRecipientPhone(" 01712345678 "), "01712345678");
  // The order that produced the real 422: 10 digits, cannot be fixed safely.
  assert.equal(normalizePathaoRecipientPhone("1995912718"), null);
  assert.equal(normalizePathaoRecipientPhone("0171234567"), null);
  assert.equal(normalizePathaoRecipientPhone(""), null);
  assert.equal(normalizePathaoRecipientPhone(null), null);
  assert.equal(normalizePathaoRecipientPhone("+14155552671"), null);
});

test("Pathao preflight: a spec-valid payload (prepaid, amount_to_collect=0) passes", () => {
  const contact = validatePathaoBookingPayload(validPathaoPayload);
  assert.equal(contact.recipientPhone, "01712345678");
  assert.equal(contact.recipientName, "Real Recipient");
  assert.equal(contact.recipientCity, 52);
  assert.equal(contact.recipientZone, 156);
  assert.equal(contact.recipientArea, 2927);
  assert.equal(contact.recipientSecondaryPhone, undefined);
});

test("Pathao preflight: COD amount and secondary phone are validated/normalized", () => {
  const contact = validatePathaoBookingPayload({
    ...validPathaoPayload,
    codAmount: 536849,
    recipientSecondaryPhone: "+8801812345678",
  });
  assert.equal(contact.recipientSecondaryPhone, "01812345678");
});

test("Pathao preflight: invalid phone is rejected with a field-level message", () => {
  assert.throws(
    () => validatePathaoBookingPayload({ ...validPathaoPayload, recipientPhone: "1995912718" }),
    /recipient_phone must be a valid BD mobile/,
  );
  assert.throws(
    () => validatePathaoBookingPayload({ ...validPathaoPayload, recipientSecondaryPhone: "123" }),
    /recipient_secondary_phone/,
  );
});

test("Pathao preflight: name/address/quantity/weight/amount bounds", () => {
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, recipientName: "Al" }), /recipient_name/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, recipientName: "x".repeat(101) }), /recipient_name/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, recipientAddress: "short" }), /recipient_address/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, recipientAddress: "x".repeat(221) }), /recipient_address/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, itemQuantity: 0 }), /item_quantity/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, itemQuantity: 1.5 }), /item_quantity/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, itemWeight: 10.5 }), /item_weight|10 kg/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, itemWeight: Number.NaN }), /item_weight|Invalid parcel weight/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, codAmount: -1 }), /amount_to_collect/);
  assert.throws(() => validatePathaoBookingPayload({ ...validPathaoPayload, codAmount: 10.5 }), /amount_to_collect/);
  // Below-minimum weight is Pathao's lowest billing band — clamped, not rejected.
  assert.doesNotThrow(() => validatePathaoBookingPayload({ ...validPathaoPayload, itemWeight: 0.3 }));
});

test("Pathao preflight: missing Pathao location ids are rejected before any call", () => {
  assert.throws(
    () => validatePathaoBookingPayload({ ...validPathaoPayload, deliveryArea: { courierCityId: null, courierZoneId: "2", courierAreaId: "3" } }),
    /recipient_city/,
  );
});

test("Pathao booking: invalid payload is REJECTED before the provider is contacted", async () => {
  let posts = 0;
  const restore = stubHttp(async () => {
    posts += 1;
    return { data: {} };
  });
  try {
    const svc = courierService as any;
    let thrown: any;
    try {
      await svc.createPathaoOrder("P_PA", { ...builderInput, recipientPhone: "1995912718" });
    } catch (e: any) {
      thrown = e;
    }
    assert.equal(thrown?.courierBookingOutcome, "REJECTED");
    assert.match(thrown?.message ?? "", /recipient_phone/);
    assert.equal(posts, 0, "provider HTTP endpoint must not be called for a preflight failure");
  } finally {
    restore();
  }
});

test("Pathao booking: 422 field errors stay REJECTED and the message names the field", async () => {
  const restore = stubHttp(async () => {
    throw httpError(422, VALIDATION_422);
  });
  try {
    const svc = courierService as any;
    let thrown: any;
    try {
      await svc.createPathaoOrder("P_PA", builderInput);
    } catch (e: any) {
      thrown = e;
    }
    assert.equal(thrown?.courierBookingOutcome, "REJECTED");
    assert.match(thrown?.message ?? "", /HTTP 422/);
    assert.match(thrown?.message ?? "", /recipient_phone/);
    assert.doesNotMatch(thrown?.message ?? "", /test-token|Bearer/i, "no credentials in the error");
  } finally {
    restore();
  }
});

test("Pathao booking: timeout after possible acceptance stays UNKNOWN", async () => {
  const restore = stubHttp(async () => {
    throw httpError(undefined, undefined, "ECONNABORTED");
  });
  try {
    const svc = courierService as any;
    let thrown: any;
    try {
      await svc.createPathaoOrder("P_PA", builderInput);
    } catch (e: any) {
      thrown = e;
    }
    assert.equal(thrown?.courierBookingOutcome, "UNKNOWN");
  } finally {
    restore();
  }
});
