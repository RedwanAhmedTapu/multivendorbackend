// tests/courier-pathao-auth.test.ts
//
// Pathao sync failure regression suite (network-free, DB-free).
//
// The production failure: the active SANDBOX credential held a cached token
// whose recorded expiry was 2026-12-05, but Pathao had already revoked it.
// `getValidPathaoToken` trusted the cached token, `city-list` returned 401 and
// the run failed with zero rows fetched. There was no 401 recovery and a
// rejected refresh token had no fallback to the password grant.
//
// These tests pin the fix:
//   1. a cached-but-rejected token is replaced and the call is retried once;
//   2. a rejected refresh token falls back to username/password;
//   3. 429 → ProviderRateLimitError (honouring Retry-After);
//   4. 5xx / timeouts → ProviderTemporaryError (the runner retries);
//   5. a second 401 is a ProviderAuthError and never loops;
//   6. SANDBOX and PRODUCTION tokens/base URLs never cross;
//   7. the adapter tolerates the shape differences and partial pages.
//
//   npx tsx --test tests/courier-pathao-auth.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { CourierService } from "../src/services/courier.service.ts";
import {
  ProviderAuthError,
  ProviderProtocolError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "../src/modules/courier/providers/adapter.types.ts";
import { createPathaoAdapter } from "../src/modules/courier/providers/pathao.adapter.ts";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  classifyProviderFailure,
  classifyStoredFailure,
} from "../src/modules/courier/connection/connection.classifier.ts";
import {
  createFakeSyncDb,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

type Env = "SANDBOX" | "PRODUCTION";

const SANDBOX_BASE = "https://courier-api-sandbox.pathao.com";
const PRODUCTION_BASE = "https://api-hermes.pathao.com";

function credential(env: Env, overrides: Record<string, any> = {}) {
  return {
    id: env === "SANDBOX" ? "cred-sb" : "cred-prod",
    environment: env,
    clientId: "client-id",
    clientSecret: "client-secret",
    username: "ops-user",
    password: "ops-pass",
    accessToken: env === "SANDBOX" ? "sb-access" : "prod-access",
    refreshToken: env === "SANDBOX" ? "sb-refresh" : "prod-refresh",
    tokenExpiresAt: new Date(Date.now() + 60 * 60_000),
    courier_providers: {
      sandboxBaseUrl: SANDBOX_BASE,
      productionBaseUrl: PRODUCTION_BASE,
    },
    ...overrides,
  };
}

function httpError(
  status: number,
  headers: Record<string, string> = {},
  data: any = { error: "provider error" },
) {
  const err: any = new Error(`Request failed with status code ${status}`);
  err.isAxiosError = true;
  err.response = { status, headers, data };
  return err;
}

interface HarnessOptions {
  credentials: Partial<Record<Env, any>>;
  get?: (url: string, config: any) => Promise<any>;
  post?: (url: string, body: any, config: any) => Promise<any>;
}

function harness(opts: HarnessOptions) {
  const svc = new CourierService();
  const state = opts.credentials;
  const requests: { method: string; url: string; token?: string; grant?: string }[] = [];
  const updates: { id: string; accessToken?: string; refreshToken?: string }[] = [];

  (svc as any).getPlatformCourierCredentials = async (providerId: string, env: Env) => {
    const row = state[env];
    return row ? { ...row, courier_providers: { ...row.courier_providers } } : null;
  };
  (svc as any).updatePlatformCourierCredentials = async (id: string, data: any) => {
    updates.push({
      id,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
    });
    for (const env of Object.keys(state) as Env[]) {
      if (state[env]?.id === id) Object.assign(state[env], data);
    }
    return state.SANDBOX ?? state.PRODUCTION;
  };
  (svc as any).axiosInstance = {
    get: async (url: string, config: any) => {
      requests.push({ method: "GET", url, token: config?.headers?.Authorization });
      return opts.get ? opts.get(url, config) : { data: { data: [] } };
    },
    post: async (url: string, body: any, config: any) => {
      requests.push({ method: "POST", url, grant: body?.grant_type });
      return opts.post ? opts.post(url, body, config) : { data: {} };
    },
  };

  return { svc, state, requests, updates };
}

function tokenResponse(accessToken: string, refreshToken = "refresh-next") {
  return {
    data: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: 3600,
    },
  };
}

test("a cached-but-revoked token is replaced and the request is retried once", async () => {
  let getCalls = 0;
  const { svc, requests, updates } = harness({
    credentials: { SANDBOX: credential("SANDBOX") },
    get: async () => {
      getCalls += 1;
      if (getCalls === 1) throw httpError(401);
      return { data: { data: [{ city_id: 1, city_name: "Dhaka" }] } };
    },
    post: async (_url, body) => {
      // Refresh token is revoked too; the password grant succeeds.
      if (body.grant_type === "refresh_token") throw httpError(401);
      return tokenResponse("fresh-access");
    },
  });

  const result = await svc.pathaoGetCities("prov-1", "SANDBOX");

  // pathaoGetCities returns the Axios response body: { data: [...] }.
  assert.deepEqual(result.data, [{ city_id: 1, city_name: "Dhaka" }]);
  assert.equal(getCalls, 2, "the call must be retried exactly once");
  const cityCalls = requests.filter((r) => r.method === "GET");
  assert.equal(cityCalls[0].token, "Bearer sb-access");
  assert.equal(cityCalls[1].token, "Bearer fresh-access");
  assert.deepEqual(
    requests.filter((r) => r.method === "POST").map((r) => r.grant),
    ["refresh_token", "password"],
  );
  assert.equal(updates.at(-1)?.accessToken, "fresh-access");
});

test("an expired token refreshes; a rejected refresh falls back to the password grant", async () => {
  const { svc, requests } = harness({
    credentials: {
      SANDBOX: credential("SANDBOX", { tokenExpiresAt: new Date(Date.now() - 60_000) }),
    },
    get: async () => ({ data: { data: [] } }),
    post: async (_url, body) => {
      if (body.grant_type === "refresh_token") throw httpError(400);
      return tokenResponse("issued-access");
    },
  });

  await svc.pathaoGetCities("prov-1", "SANDBOX");

  assert.deepEqual(
    requests.filter((r) => r.method === "POST").map((r) => r.grant),
    ["refresh_token", "password"],
  );
  assert.equal(requests.find((r) => r.method === "GET")?.token, "Bearer issued-access");
});

test("429 becomes a retryable rate-limit error that honours Retry-After", async () => {
  const { svc } = harness({
    credentials: { SANDBOX: credential("SANDBOX") },
    get: async () => {
      throw httpError(429, { "retry-after": "2" });
    },
  });

  await assert.rejects(
    () => svc.pathaoGetCities("prov-1", "SANDBOX"),
    (err: unknown) =>
      err instanceof ProviderRateLimitError && (err as ProviderRateLimitError).retryAfterMs === 2000,
  );
});

test("5xx and timeouts become retryable temporary errors", async () => {
  const serverError = harness({
    credentials: { SANDBOX: credential("SANDBOX") },
    get: async () => {
      throw httpError(503);
    },
  });
  await assert.rejects(
    () => serverError.svc.pathaoGetCities("prov-1", "SANDBOX"),
    (err: unknown) => err instanceof ProviderTemporaryError,
  );

  const timeout = harness({
    credentials: { SANDBOX: credential("SANDBOX") },
    get: async () => {
      const err: any = new Error("timeout of 30000ms exceeded");
      err.code = "ECONNABORTED";
      throw err;
    },
  });
  await assert.rejects(
    () => timeout.svc.pathaoGetCities("prov-1", "SANDBOX"),
    (err: unknown) => err instanceof ProviderTemporaryError,
  );
});

test("a second 401 is an auth error and never loops", async () => {
  let getCalls = 0;
  const { svc } = harness({
    credentials: { SANDBOX: credential("SANDBOX") },
    get: async () => {
      getCalls += 1;
      throw httpError(401);
    },
    post: async () => tokenResponse("still-rejected"),
  });

  await assert.rejects(
    () => svc.pathaoGetCities("prov-1", "SANDBOX"),
    (err: unknown) => err instanceof ProviderAuthError,
  );
  assert.equal(getCalls, 2, "exactly one retry, never a loop");
});

test("SANDBOX and PRODUCTION never share a token or a base URL", async () => {
  const { svc, requests } = harness({
    credentials: {
      SANDBOX: credential("SANDBOX"),
      PRODUCTION: credential("PRODUCTION"),
    },
    get: async () => ({ data: { data: [] } }),
  });

  await svc.pathaoGetCities("prov-1", "SANDBOX");
  await svc.pathaoGetCities("prov-1", "PRODUCTION");

  const [sandboxCall, productionCall] = requests.filter((r) => r.method === "GET");
  assert.ok(sandboxCall.url.startsWith(SANDBOX_BASE));
  assert.equal(sandboxCall.token, "Bearer sb-access");
  assert.ok(productionCall.url.startsWith(PRODUCTION_BASE));
  assert.equal(productionCall.token, "Bearer prod-access");
});

test("adapter walks the hierarchy one provider request per page and drops bad rows", async () => {
  const calls: string[] = [];
  const seenEnvironments = new Set<string>();
  const adapter = createPathaoAdapter({
    async pathaoGetCities(_p, env) {
      seenEnvironments.add(String(env));
      calls.push("cities");
      return {
        data: {
          data: [
            { city_id: 1, city_name: "Dhaka" },
            { city_id: 2, city_name: "No Zones City" },
          ],
        },
      };
    },
    async pathaoGetZones(_p, cityId, env) {
      seenEnvironments.add(String(env));
      calls.push(`zones:${cityId}`);
      // Bare array shape (no outer data). City 2 has no zones.
      return cityId === 1 ? [{ zone_id: 10, zone_name: "Gulshan" }] : [];
    },
    async pathaoGetAreas(_p, zoneId, env) {
      seenEnvironments.add(String(env));
      calls.push(`areas:${zoneId}`);
      return {
        data:
          zoneId === 10
            ? [
                { area_id: 100, area_name: "Gulshan 1", post_code: 1212 },
                { area_id: 0, area_name: "bad id" },
                { area_id: 101, area_name: "   " },
              ]
            : [],
      };
    },
  });

  const items: any[] = [];
  let checkpoint: any = null;
  let pages = 0;
  do {
    const before = calls.length;
    const page = await adapter.fetchLocationPage({
      courierProviderId: "prov-1",
      environment: "PRODUCTION",
      checkpoint,
    });
    // The whole point of the split: no page may chain several HTTP calls.
    assert.ok(
      calls.length - before <= 1,
      `page ${pages + 1} made ${calls.length - before} provider calls`,
    );
    pages += 1;
    items.push(...page.items);
    checkpoint = page.nextCheckpoint;
  } while (checkpoint && pages < 20);

  // The ZONE row is the mapping unit; the AREA row is a booking id.
  assert.deepEqual(items.map((i) => i.externalId), ["zone:10", "100"]);
  assert.deepEqual(items.map((i) => i.level), ["ZONE", "AREA"]);
  assert.equal(items[0].externalParentId, "1");
  assert.equal(items[0].name, "Gulshan");
  assert.equal(items[1].providerCode, "1212");
  assert.equal(items[1].zoneName, "Gulshan");
  // One request per phase; an exhausted city costs no request.
  assert.deepEqual(calls, ["cities", "zones:1", "areas:10", "zones:2"]);
  assert.deepEqual([...seenEnvironments], ["PRODUCTION"]);

  // A non-list payload is a protocol error, not a crash.
  const brokenAdapter = createPathaoAdapter({
    async pathaoGetCities() {
      return { data: { message: "unexpected envelope" } };
    },
    async pathaoGetZones() {
      return [];
    },
    async pathaoGetAreas() {
      return [];
    },
  });
  await assert.rejects(
    () =>
      brokenAdapter.fetchLocationPage({
        courierProviderId: "prov-1",
        environment: "SANDBOX",
        checkpoint: null,
      }),
    (err: unknown) => err instanceof ProviderProtocolError,
  );
});

test("the sync runner does not retry an auth failure", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  let attempts = 0;

  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: {
      supportsLocationSync: true,
      supportsStoreSync: true,
      supportsLiveQuote: true,
      supportsPricingRules: true,
      supportsBooking: true,
      supportsTracking: true,
      supportsWebhook: true,
      supportsCancellation: false,
      supportsReturnShipment: false,
      locationSyncStrategy: "FULL_ONLY",
      locationPagination: "NESTED_PARENT",
      locationIdentity: "STABLE_PROVIDER_ID",
    },
    async fetchLocationPage() {
      attempts += 1;
      throw new ProviderAuthError("Pathao rejected the city list request");
    },
  };

  const service = createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
  });

  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "FAILED");
  assert.equal(attempts, 1, "bad credentials must fail fast, not retry");
  assert.equal(state.batches.length, 1);
  assert.match(String(run.lastError), /rejected|credentials/i);
});

test("pathao declares a 60s page budget and the engine honours it", async () => {
  assert.equal(
    createPathaoAdapter({
      pathaoGetCities: async () => [],
      pathaoGetZones: async () => [],
      pathaoGetAreas: async () => [],
    }).pageTimeoutMs,
    60_000,
  );

  // Wiring check with a tiny budget so the test stays fast: a page that never
  // answers must fail on the adapter's budget, not the 30s engine default.
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  let attempts = 0;
  const slowAdapter: any = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: {
      supportsLocationSync: true,
      supportsStoreSync: false,
      supportsLiveQuote: true,
      supportsPricingRules: true,
      supportsBooking: true,
      supportsTracking: true,
      supportsWebhook: true,
      supportsCancellation: false,
      supportsReturnShipment: false,
      locationSyncStrategy: "FULL_ONLY",
      locationPagination: "NESTED_PARENT",
      locationIdentity: "STABLE_PROVIDER_ID",
    },
    pageTimeoutMs: 25,
    async fetchLocationPage() {
      attempts += 1;
      return new Promise(() => {});
    },
  };
  const service = createSyncService({
    db,
    registry: new AdapterRegistry([slowAdapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
    maxAttemptsPerPage: 1,
  });

  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "FAILED");
  assert.equal(attempts, 1);
  assert.match(String(run.lastError), /timed out after 25ms/);
});

// ── Token endpoints report bad credentials as 400/422 ───────────────────────
//
// The PRODUCTION "Test connection" against a fake credential 400'd on the
// token endpoint and was reported as SHAPE_MISMATCH ("check the API version").
// OAuth `invalid_client` arrives as 400/422, so those statuses are auth errors
// at the token step; only a 2xx without a token is a shape problem.

const LOGIN_REJECTED =
  "Pathao rejected the login. Check client ID, client secret, username and password.";

for (const status of [400, 422]) {
  test(`the token endpoint answering ${status} (invalid_client) is an auth error`, async () => {
    const { svc } = harness({
      credentials: {
        SANDBOX: credential("SANDBOX", {
          tokenExpiresAt: new Date(Date.now() - 60_000),
          refreshToken: null,
        }),
      },
      post: async () => {
        throw httpError(status, {}, { error: "invalid_client", error_description: "Bad credentials" });
      },
    });

    let caught: unknown;
    await assert.rejects(
      () => svc.pathaoGetCities("prov-1", "SANDBOX"),
      (err: unknown) => {
        caught = err;
        return err instanceof ProviderAuthError;
      },
    );

    const classified = classifyProviderFailure(caught, {
      providerLabel: "Pathao",
      step: "TOKEN",
    });
    assert.equal(classified.category, "AUTH_FAILED");
    assert.equal(classified.httpStatus, status);
    assert.equal(classified.message, LOGIN_REJECTED);
    assert.ok(
      !classified.message.includes("Bad credentials"),
      "the provider body must never be echoed",
    );
  });
}

test("a 200 without access_token is a shape problem, not an auth one", async () => {
  const { svc } = harness({
    credentials: {
      SANDBOX: credential("SANDBOX", {
        tokenExpiresAt: new Date(Date.now() - 60_000),
        refreshToken: null,
      }),
    },
    post: async () => ({ data: { expires_in: 3600 } }),
  });

  let caught: unknown;
  await assert.rejects(
    () => svc.pathaoIssueToken("prov-1", "SANDBOX"),
    (err: unknown) => {
      caught = err;
      return err instanceof ProviderProtocolError;
    },
  );

  const classified = classifyProviderFailure(caught, {
    providerLabel: "Pathao",
    step: "TOKEN",
  });
  assert.equal(classified.category, "SHAPE_MISMATCH");
  assert.match(classified.message, /not the expected shape/);
});

test("a sync run rejected at login with 400 reports AUTH_FAILED and is not retried", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  let tokenCalls = 0;
  let cityCalls = 0;

  const { svc } = harness({
    credentials: {
      SANDBOX: credential("SANDBOX", {
        tokenExpiresAt: new Date(Date.now() - 60_000),
        refreshToken: null,
      }),
    },
    post: async () => {
      tokenCalls += 1;
      throw httpError(400, {}, { error: "invalid_client" });
    },
    get: async () => {
      cityCalls += 1;
      return { data: { data: [] } };
    },
  });

  const adapter = createPathaoAdapter({
    pathaoGetCities: (providerId, environment) => svc.pathaoGetCities(providerId, environment),
    pathaoGetZones: (providerId, cityId, environment) =>
      svc.pathaoGetZones(providerId, cityId, environment),
    pathaoGetAreas: (providerId, zoneId, environment) =>
      svc.pathaoGetAreas(providerId, zoneId, environment),
  });

  const service = createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
  });

  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "FAILED");
  assert.equal(tokenCalls, 1, "an auth failure must not be retried");
  assert.equal(cityCalls, 0, "no data request after the login was rejected");
  const classified = classifyStoredFailure(run.lastError, "Pathao");
  assert.equal(classified.category, "AUTH_FAILED");
  assert.equal(classified.message, LOGIN_REJECTED);
});
