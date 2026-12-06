// tests/courier-booking-environment.test.ts
//
// Active environment: booking safety.
//   - the live environment resolves from the stored setting; absent / invalid /
//     unreadable resolves SANDBOX (never PRODUCTION);
//   - COURIER_BOOKING_ENV=sandbox FORCES SANDBOX (the DB can never lift it) and
//     only that literal binds — "production" is ignored;
//   - booking threads the resolved environment to the area lookups and the
//     provider order call;
//   - an order placed in a different environment is refused with the exact
//     message, before the claim and before any provider call;
//   - SANDBOX refuses Steadfast (no sandbox endpoint).
// DB-free: provider calls and Prisma delegates are stubbed, exactly like
// tests/courier-booking-intent.test.ts. No courier API is contacted.
// Run with:
//   npx tsx --test tests/courier-booking-environment.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import courierService, {
  courierServiceDb,
  BOOKING_PENDING,
} from "../src/services/courier.service.ts";
import { prismaDirect } from "../src/config/prisma.ts";
import {
  getActiveEnvironment,
  setActiveEnvironmentReaderForTests,
  resetActiveEnvironmentCacheForTests,
} from "../src/modules/courier/active-environment.ts";
import { setOrderEnvironmentReaderForTests } from "../src/services/order-environment.ts";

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

const intentRow = (over: Row = {}): Row => ({
  id: "INT1",
  orderId: "O1",
  vendorId: "V1",
  vendorOrderId: "VO1",
  warehouseId: "WH1",
  courierProviderId: "P_PA",
  merchantReference: "VO1-WH1",
  recipientName: "Recipient",
  recipientPhone: "01700000000",
  recipientAddress: "Address",
  deliveryLocationId: "LOC_CUST",
  itemDescription: "Shirt x1",
  itemQuantity: 1,
  itemWeight: 0.5,
  specialInstruction: null,
  codAmount: 1234,
  deliveryType: "STANDARD",
  shipmentKind: "REGULAR",
  status: "PENDING_PICKUP",
  courierStatus: BOOKING_PENDING,
  courierTrackingId: null,
  consignmentId: null,
  returnConsignmentId: null,
  pickupStoreId: null,
  ...over,
});

const PATHAO = {
  courierProviderId: "P_PA",
  courierName: "Pathao",
  pricing: { courierProviderId: "P_PA", courierName: "Pathao", deliveryCharge: 100, codCharge: 0, totalCharge: 100, estimatedDeliveryDays: 3 },
};

const STEADFAST = {
  courierProviderId: "P_SF",
  courierName: "Steadfast",
  pricing: { courierProviderId: "P_SF", courierName: "Steadfast", deliveryCharge: 60, codCharge: 0, totalCharge: 60, estimatedDeliveryDays: 2 },
};

function setup(rows: Row[], selected: Row) {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (had ? (obj[key] = orig) : delete obj[key]));
  };
  const db = courierServiceDb as any;
  const areaWheres: Row[] = [];
  const pathaoCalls: any[][] = [];
  const selections: any[] = [];

  set(db.courierOrder, "findFirst", async ({ where }: any) => {
    const r = rows.find((x) => matches(x, where));
    return r ? { ...r } : null;
  });
  set(db.courierOrder, "updateMany", async ({ where, data }: any) => {
    const hit = rows.filter((r) => matches(r, where));
    for (const r of hit) Object.assign(r, data);
    return { count: hit.length };
  });
  set(db.vendorWarehouse, "findFirst", async ({ where }: any) =>
    where.id === "WH1" && where.vendorId === "V1" ? { id: "WH1", locationId: "LOC_WH" } : null,
  );
  set(db.courierServicableAreas, "findFirst", async ({ where }: any) => {
    areaWheres.push(where);
    return { id: "AREA" };
  });
  set(db.auditLog, "create", async ({ data }: any) => data);
  set(prismaDirect as any, "$transaction", async (fn: any) =>
    fn({
      courierOrder: {
        updateMany: async ({ where, data }: any) => {
          const hit = rows.filter((r) => matches(r, where));
          for (const r of hit) Object.assign(r, data);
          return { count: hit.length };
        },
        findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      },
      courierTrackingHistory: { create: async ({ data }: any) => data },
    }),
  );
  set(db, "$transaction", async () => assert.fail("booking writes must use prismaDirect.$transaction"));

  let providerCalls = 0;
  set(courierService, "selectBestCourier", async (criteria: any) => {
    selections.push(criteria);
    return selected;
  });
  set(courierService, "resolveWarehousePickup", async () => ({
    credentialId: "CRED",
    mapping: {
      id: "MP1",
      warehouseId: "WH1",
      vendorId: "V1",
      courierCredentialId: "CRED",
      providerStoreId: "10",
      providerAreaId: "20",
    },
  }));
  set(courierService, "createPathaoOrder", async (...args: any[]) => {
    providerCalls += 1;
    pathaoCalls.push(args);
    return { data: { consignment_id: "PA1" } };
  });
  set(courierService, "createRedXOrder", async (...args: any[]) => args);
  set(courierService, "steadfastCreateOrder", async (...args: any[]) => {
    providerCalls += 1;
    return { consignment: { tracking_code: "TRK1", consignment_id: 555 } };
  });

  return {
    areaWheres,
    pathaoCalls,
    selections,
    get providerCalls() {
      return providerCalls;
    },
    restore: () => restores.reverse().forEach((r) => r()),
  };
}

const ORIGINAL_FLAG = process.env.COURIER_BOOKING_ENV;

function resetState() {
  setActiveEnvironmentReaderForTests(null);
  setOrderEnvironmentReaderForTests(null);
  resetActiveEnvironmentCacheForTests();
}

async function withServerFlag<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (value === undefined) delete process.env.COURIER_BOOKING_ENV;
  else process.env.COURIER_BOOKING_ENV = value;
  try {
    return await fn();
  } finally {
    if (ORIGINAL_FLAG === undefined) delete process.env.COURIER_BOOKING_ENV;
    else process.env.COURIER_BOOKING_ENV = ORIGINAL_FLAG;
    resetActiveEnvironmentCacheForTests();
  }
}

beforeEach(() => {
  delete process.env.COURIER_BOOKING_ENV;
  resetState();
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.COURIER_BOOKING_ENV;
  else process.env.COURIER_BOOKING_ENV = ORIGINAL_FLAG;
  resetState();
});

// ==================== RESOLUTION PRECEDENCE ====================

test("missing setting resolves SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => null);
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
  assert.equal(state.forcedByServer, false);
});

test("stored PRODUCTION resolves PRODUCTION / SETTING", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "PRODUCTION");
  assert.equal(state.reason, "SETTING");
  assert.equal(state.forcedByServer, false);
});

test("COURIER_BOOKING_ENV=sandbox forces SANDBOX even when the setting says PRODUCTION", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  await withServerFlag("sandbox", async () => {
    const state = await getActiveEnvironment({ forceRefresh: true });
    assert.equal(state.environment, "SANDBOX");
    assert.equal(state.reason, "FORCED_BY_SERVER");
    assert.equal(state.forcedByServer, true);
  });
});

test('COURIER_BOOKING_ENV=production is ignored (only the literal "sandbox" binds)', async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  await withServerFlag("production", async () => {
    const state = await getActiveEnvironment({ forceRefresh: true });
    assert.equal(state.environment, "PRODUCTION");
    assert.equal(state.reason, "SETTING");
    assert.equal(state.forcedByServer, false);
  });
});

test("invalid stored value resolves SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "staging" }));
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
});

test("an unreadable setting resolves SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => {
    throw new Error("settings table unreadable");
  });
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
});

// ==================== BOOKING THREADS THE RESOLVED ENVIRONMENT ====================

test("booking defaults to SANDBOX and threads it to selection, areas and the provider", async () => {
  const rows = [intentRow()];
  const env = setup(rows, PATHAO);
  try {
    await courierService.createCourierOrderForVendor("O1", "V1", { intentId: "INT1" } as any);
    assert.equal(env.providerCalls, 1);
    assert.equal(env.selections[0].environment, "SANDBOX");
    assert.ok(env.areaWheres.length >= 2, "pickup + delivery lookups ran");
    for (const where of env.areaWheres) assert.equal(where.environment, "SANDBOX");
    assert.equal(env.pathaoCalls[0][2], "SANDBOX", "provider order call received SANDBOX");
  } finally {
    env.restore();
  }
});

test("booking uses a stored PRODUCTION setting for selection, areas and the provider", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  const rows = [intentRow()];
  const env = setup(rows, PATHAO);
  try {
    await courierService.createCourierOrderForVendor("O1", "V1", {
      intentId: "INT1",
      preselectedCourier: PATHAO,
    } as any);
    assert.equal(env.providerCalls, 1);
    for (const where of env.areaWheres) assert.equal(where.environment, "PRODUCTION");
    assert.equal(env.pathaoCalls[0][2], "PRODUCTION", "provider order call received PRODUCTION");
  } finally {
    env.restore();
  }
});

test("the server flag forces SANDBOX for booking despite a stored PRODUCTION setting", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  const rows = [intentRow()];
  const env = setup(rows, PATHAO);
  try {
    await withServerFlag("sandbox", () =>
      courierService.createCourierOrderForVendor("O1", "V1", {
        intentId: "INT1",
        preselectedCourier: PATHAO,
      } as any),
    );
    assert.equal(env.providerCalls, 1);
    for (const where of env.areaWheres) assert.equal(where.environment, "SANDBOX");
    assert.equal(env.pathaoCalls[0][2], "SANDBOX");
  } finally {
    env.restore();
  }
});

// ==================== CROSS-ENVIRONMENT REFUSAL ====================

test("booking refuses an order placed in another environment, before the claim and any provider call", async () => {
  // Live system SANDBOX (default); the order was placed in PRODUCTION.
  setOrderEnvironmentReaderForTests((table, id) =>
    table === "orders" && id === "O1" ? "PRODUCTION" : null,
  );
  const rows = [intentRow()];
  const env = setup(rows, PATHAO);
  try {
    await assert.rejects(
      courierService.createCourierOrderForVendor("O1", "V1", {
        intentId: "INT1",
        preselectedCourier: PATHAO,
      } as any),
      (e: any) => {
        assert.equal(e.courierBookingOutcome, "REJECTED");
        assert.equal(
          e.message,
          "This order was placed in PRODUCTION; the system is now SANDBOX. Re-quote or cancel.",
        );
        return true;
      },
    );
    assert.equal(env.providerCalls, 0, "no provider call was made");
    assert.equal(rows[0].courierStatus, BOOKING_PENDING, "the intent was left unclaimed");
  } finally {
    env.restore();
  }
});

test("the booking intent's stored environment is used when the order row has none", async () => {
  setOrderEnvironmentReaderForTests((table, id) =>
    table === "courier_orders" && id === "INT1" ? "PRODUCTION" : null,
  );
  const rows = [intentRow()];
  const env = setup(rows, PATHAO);
  try {
    await assert.rejects(
      courierService.createCourierOrderForVendor("O1", "V1", {
        intentId: "INT1",
        preselectedCourier: PATHAO,
      } as any),
      (e: any) => {
        assert.equal(e.courierBookingOutcome, "REJECTED");
        assert.match(e.message, /placed in PRODUCTION; the system is now SANDBOX/);
        return true;
      },
    );
    assert.equal(env.providerCalls, 0);
    assert.equal(rows[0].courierStatus, BOOKING_PENDING);
  } finally {
    env.restore();
  }
});

test("SANDBOX refuses Steadfast before any provider call", async () => {
  const rows = [intentRow({ courierProviderId: "P_SF" })];
  const env = setup(rows, STEADFAST);
  try {
    await assert.rejects(
      courierService.createCourierOrderForVendor("O1", "V1", {
        intentId: "INT1",
        preselectedCourier: STEADFAST,
      } as any),
      (e: any) => {
        assert.equal(e.courierBookingOutcome, "REJECTED");
        assert.match(e.message, /sandbox/i);
        return true;
      },
    );
    assert.equal(env.providerCalls, 0, "no Steadfast call was made");
  } finally {
    env.restore();
  }
});
