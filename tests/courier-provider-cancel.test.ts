// tests/courier-provider-cancel.test.ts
//
// Provider-side cancellation (cancelConsignmentAtProvider):
//   • RedX: real PATCH /parcels cancel — "Request Accepted" is reported as
//     REQUESTED (acceptance, not confirmation), success=false as REJECTED,
//     transport failure as ERROR. Every outcome is audited in
//     courier_tracking_history.
//   • Pathao / Steadfast: no verified cancel API → explicit UNSUPPORTED
//     with the manual action; NO provider HTTP call is made and nothing is
//     reported as cancelled.
//   • Unbooked / picked-up / delivered / returned shipments → SKIPPED.
//
// DB-free: Prisma delegates and the axios instance are stubbed.
// Run with: npx tsx --test tests/courier-provider-cancel.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { courierServiceDb } from "../src/services/courier.service.ts";
import courierService from "../src/services/courier.service.ts";

type Row = Record<string, any>;

function setup(co: Row | null, opts: { patch?: (url: string, body: any, config: any) => Promise<any> } = {}) {
  const svc = courierService as any;
  const history: Row[] = [];
  const requests: { url: string; body: any; headers: any }[] = [];
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };

  set(courierServiceDb.courierOrder as any, "findUnique", async () => co);
  set(courierServiceDb.courierTrackingHistory as any, "create", async ({ data }: any) => {
    history.push(data);
    return data;
  });
  const origCreds = svc.getPlatformCourierCredentials;
  svc.getPlatformCourierCredentials = async () => ({
    id: "cred-1",
    bearerToken: "redx-jwt",
    courier_providers: {
      slug: "redx",
      name: "RedX",
      sandboxBaseUrl: "https://sandbox.redx.com.bd/v1.0.0-beta",
      productionBaseUrl: "https://openapi.redx.com.bd/v1.0.0-beta",
    },
  });
  restores.push(() => (svc.getPlatformCourierCredentials = origCreds));
  const origEnv = svc.shipmentEnvironment;
  svc.shipmentEnvironment = async () => "SANDBOX";
  restores.push(() => (svc.shipmentEnvironment = origEnv));
  const origPatch = svc.axiosInstance?.patch;
  svc.axiosInstance = svc.axiosInstance ?? {};
  svc.axiosInstance.patch = async (url: string, body: any, config: any) => {
    requests.push({ url, body, headers: config?.headers });
    return opts.patch ? opts.patch(url, body, config) : { data: { success: true, message: "Request Accepted" } };
  };
  restores.push(() => (svc.axiosInstance.patch = origPatch));

  return {
    svc,
    history,
    requests,
    restore: () => restores.forEach((r) => r()),
  };
}

const bookedRedx = (over: Row = {}): Row => ({
  id: "CO1",
  orderId: "O1",
  courierProviderId: "P_REDX",
  status: "CANCELLED",
  courierStatus: "Cancelled by platform",
  courierTrackingId: "TRK123",
  pickedUpAt: null,
  deliveredAt: null,
  returnedAt: null,
  courier_providers: { slug: "redx", name: "RedX" },
  ...over,
});

test("RedX booked shipment: PATCH /parcels cancel is REQUESTED, not CONFIRMED", async () => {
  const { svc, history, requests, restore } = setup(bookedRedx());
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1", { reason: "customer cancelled" });
    assert.equal(res.result, "REQUESTED");
    assert.equal(res.attempted, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://sandbox.redx.com.bd/v1.0.0-beta/parcels");
    assert.equal(requests[0].headers["API-ACCESS-TOKEN"], "Bearer redx-jwt");
    assert.deepEqual(requests[0].body, {
      entity_type: "parcel-tracking-id",
      entity_id: "TRK123",
      update_details: { property_name: "status", new_value: "cancelled", reason: "customer cancelled" },
    });
    assert.equal(history.length, 1);
    assert.equal(history[0].courierStatus, "Cancel requested at provider");
  } finally {
    restore();
  }
});

test("RedX success=false is a confirmed REJECTED, still audited", async () => {
  const { svc, history, restore } = setup(bookedRedx(), {
    patch: async () => ({ data: { success: false, message: "already picked up" } }),
  });
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "REJECTED");
    assert.equal(history[0].courierStatus, "Cancel rejected by provider");
  } finally {
    restore();
  }
});

test("RedX transport failure is ERROR — never reported as cancelled", async () => {
  const { svc, history, restore } = setup(bookedRedx(), {
    patch: async () => {
      const e: any = new Error("timeout of 15000ms exceeded");
      e.code = "ECONNABORTED";
      throw e;
    },
  });
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "ERROR");
    assert.equal(history[0].courierStatus, "Cancel request failed");
  } finally {
    restore();
  }
});

test("Steadfast shipment: UNSUPPORTED with manual action, zero HTTP calls", async () => {
  const { svc, history, requests, restore } = setup(
    bookedRedx({ courier_providers: { slug: "steadfast", name: "Steadfast" } }),
  );
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "UNSUPPORTED");
    assert.equal(res.attempted, false);
    assert.match(res.detail ?? "", /return request|merchant panel/i);
    assert.equal(requests.length, 0);
    assert.equal(history.length, 0);
  } finally {
    restore();
  }
});

test("Pathao shipment: UNSUPPORTED — no fake success", async () => {
  const { svc, requests, restore } = setup(
    bookedRedx({ courier_providers: { slug: "pathao", name: "Pathao" } }),
  );
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "UNSUPPORTED");
    assert.equal(requests.length, 0);
  } finally {
    restore();
  }
});

test("unbooked intent (no tracking id) is SKIPPED without provider call", async () => {
  const { svc, requests, restore } = setup(bookedRedx({ courierTrackingId: null }));
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "SKIPPED");
    assert.equal(requests.length, 0);
  } finally {
    restore();
  }
});

test("picked-up shipment is SKIPPED — returns use the return-request flow", async () => {
  const { svc, requests, restore } = setup(bookedRedx({ pickedUpAt: new Date() }));
  try {
    const res = await svc.cancelConsignmentAtProvider("CO1");
    assert.equal(res.result, "SKIPPED");
    assert.equal(requests.length, 0);
  } finally {
    restore();
  }
});

test("missing courier order is SKIPPED", async () => {
  const { svc, restore } = setup(null);
  try {
    const res = await svc.cancelConsignmentAtProvider("NOPE");
    assert.equal(res.result, "SKIPPED");
  } finally {
    restore();
  }
});
