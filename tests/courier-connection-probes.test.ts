// tests/courier-connection-probes.test.ts
//
// The adapter-side read-only probes used by "Test connection". No network.
//
//   npx tsx --test tests/courier-connection-probes.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPathaoAdapter } from "../src/modules/courier/providers/pathao.adapter.ts";
import { createRedxAdapter } from "../src/modules/courier/providers/redx.adapter.ts";
import { createSteadfastAdapter } from "../src/modules/courier/providers/steadfast.adapter.ts";
import {
  ProviderAuthError,
  ProviderProtocolError,
} from "../src/modules/courier/providers/adapter.types.ts";

test("pathao token probe returns only the token lifetime, never the token", async () => {
  const calls: string[] = [];
  const adapter = createPathaoAdapter({
    async pathaoIssueToken() {
      calls.push("issue-token");
      return { access_token: "SECRET-TOKEN-VALUE", refresh_token: "SECRET", expires_in: 3600 };
    },
    async pathaoGetCities() {
      calls.push("cities");
      return { data: { data: [] } };
    },
    async pathaoGetZones() {
      throw new Error("not used");
    },
    async pathaoGetAreas() {
      throw new Error("not used");
    },
  });

  const issued = await adapter.connection!.issueToken!("prov_pathao", "SANDBOX");
  assert.deepEqual(issued, { expiresInSeconds: 3600 });
  assert.ok(!JSON.stringify(issued).includes("SECRET"));
  assert.deepEqual(calls, ["issue-token"]);
});

test("pathao token probe reports an unknown lifetime as null", async () => {
  const adapter = createPathaoAdapter({
    async pathaoIssueToken() {
      return { expires_in: undefined };
    },
    async pathaoGetCities() {
      return { data: { data: [] } };
    },
    async pathaoGetZones() {
      throw new Error("not used");
    },
    async pathaoGetAreas() {
      throw new Error("not used");
    },
  });
  assert.deepEqual(await adapter.connection!.issueToken!("prov", "SANDBOX"), {
    expiresInSeconds: null,
  });
});

test("pathao read-only probe reads the city list only and counts rows", async () => {
  const calls: string[] = [];
  const adapter = createPathaoAdapter({
    async pathaoIssueToken() {
      calls.push("issue-token");
      return { expires_in: 3600 };
    },
    async pathaoGetCities() {
      calls.push("cities");
      return { data: { data: [{ city_id: 1 }, { city_id: 2 }] } };
    },
    async pathaoGetZones() {
      calls.push("zones");
      return { data: { data: [] } };
    },
    async pathaoGetAreas() {
      calls.push("areas");
      return { data: { data: [] } };
    },
  });

  const result = await adapter.connection!.readOnly("prov_pathao", "SANDBOX");
  assert.deepEqual(result, { count: 2 });
  assert.deepEqual(calls, ["cities"]);
});

test("pathao read-only probe rejects a non-list answer as SHAPE_MISMATCH input", async () => {
  const adapter = createPathaoAdapter({
    async pathaoGetCities() {
      return { data: { message: "ok" } };
    },
    async pathaoGetZones() {
      return { data: { data: [] } };
    },
    async pathaoGetAreas() {
      return { data: { data: [] } };
    },
  });
  await assert.rejects(
    () => adapter.connection!.readOnly("prov_pathao", "SANDBOX"),
    (err: any) => err instanceof ProviderProtocolError,
  );
});

test("redx read-only probe lists areas with the saved token and counts them", async () => {
  const calls: Array<[string, unknown]> = [];
  const adapter = createRedxAdapter({
    async redxGetAreas(providerId, filters, environment) {
      calls.push([providerId, { filters, environment }]);
      return { areas: [{ id: 1 }, { id: 2 }, { id: 3 }] };
    },
  });
  const result = await adapter.connection!.readOnly("prov_redx", "SANDBOX");
  assert.deepEqual(result, { count: 3 });
  assert.deepEqual(calls, [["prov_redx", { filters: undefined, environment: "SANDBOX" }]]);
});

test("redx read-only probe rejects a missing areas list", async () => {
  const adapter = createRedxAdapter({
    async redxGetAreas() {
      return { message: "no areas key" };
    },
  });
  await assert.rejects(
    () => adapter.connection!.readOnly("prov_redx", "SANDBOX"),
    (err: any) => err instanceof ProviderProtocolError,
  );
});

test("steadfast declares no sandbox and reads only the balance endpoint", async () => {
  const calls: string[] = [];
  const adapter = createSteadfastAdapter({
    async steadfastGetBalance(providerId, environment) {
      calls.push(`${providerId}:${environment}`);
      return { status: 200, current_balance: 1234 };
    },
  });
  assert.equal(adapter.connection!.supportsSandbox, false);
  assert.deepEqual(await adapter.connection!.readOnly("prov_steadfast", "PRODUCTION"), {
    count: null,
  });
  assert.deepEqual(calls, ["prov_steadfast:PRODUCTION"]);
});

test("steadfast maps a rejected key to ProviderAuthError and a bad shape to ProviderProtocolError", async () => {
  const unauthorized = createSteadfastAdapter({
    async steadfastGetBalance() {
      return { status: 401, message: "Unauthorized" };
    },
  });
  await assert.rejects(
    () => unauthorized.connection!.readOnly("prov", "PRODUCTION"),
    (err: any) => err instanceof ProviderAuthError,
  );

  const badShape = createSteadfastAdapter({
    async steadfastGetBalance() {
      return { status: 200 };
    },
  });
  await assert.rejects(
    () => badShape.connection!.readOnly("prov", "PRODUCTION"),
    (err: any) => err instanceof ProviderProtocolError,
  );
});
