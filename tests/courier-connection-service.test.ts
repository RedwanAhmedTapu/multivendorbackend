// tests/courier-connection-service.test.ts
//
// The admin "Test connection" probe and courier_connection_checks history.
// Everything is mocked: no network, no database, no provider call.
//
//   npx tsx --test tests/courier-connection-service.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import {
  ProviderAuthError,
  ProviderProtocolError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "../src/modules/courier/providers/adapter.types.ts";
import {
  createConnectionService,
  recordSyncRunCheck,
  type ConnectionLogger,
} from "../src/modules/courier/connection/connection.service.ts";
import { classifyProviderFailure } from "../src/modules/courier/connection/connection.classifier.ts";

const quiet: ConnectionLogger = { info: () => {}, warn: () => {}, error: () => {} };

function makeProvider(overrides: Record<string, any> = {}) {
  return {
    id: "prov_pathao",
    slug: "pathao",
    name: "Pathao",
    displayName: "Pathao",
    isActive: true,
    sandboxBaseUrl: "https://courier-api-sandbox.pathao.com",
    productionBaseUrl: "https://api-hermes.pathao.com",
    ...overrides,
  };
}

function makeCredential(overrides: Record<string, any> = {}) {
  return {
    id: "cred_sandbox",
    courierProviderId: "prov_pathao",
    vendorId: null,
    environment: "SANDBOX",
    isActive: true,
    tokenExpiresAt: null,
    updatedAt: new Date("2026-11-01T00:00:00Z"),
    ...overrides,
  };
}

function credentialMatches(row: any, where: Record<string, any> = {}) {
  return (
    (!where.id || row.id === where.id) &&
    (!where.courierProviderId || row.courierProviderId === where.courierProviderId) &&
    (!("vendorId" in where) || row.vendorId === where.vendorId) &&
    (!where.environment || row.environment === where.environment) &&
    (where.isActive === undefined || row.isActive === where.isActive)
  );
}

function project(row: any, select: Record<string, any> | undefined) {
  if (!row || !select) return row;
  return Object.fromEntries(
    Object.keys(select)
      .filter((key) => select[key])
      .map((key) => [key, row[key]]),
  );
}

function createFakeDb(options: {
  providers?: any[];
  credentials?: any[];
  history?: any[];
  failCreates?: boolean;
  failReads?: boolean;
} = {}) {
  const providers = options.providers ?? [];
  const credentials = options.credentials ?? [];
  const state = {
    creates: [] as any[],
    history: [...(options.history ?? [])] as any[],
  };

  const db: any = {
    courierProviders: {
      async findFirst({ where }: any) {
        const clauses = where?.OR ?? [];
        return (
          providers.find((p) =>
            clauses.some((c: any) => c.id === p.id || c.slug === p.slug),
          ) ?? null
        );
      },
      async findUnique({ where }: any) {
        return providers.find((p) => p.id === where.id) ?? null;
      },
    },
    courierCredential: {
      async findFirst({ where, select }: any) {
        return project(credentials.find((c) => credentialMatches(c, where)) ?? null, select);
      },
      async findUnique({ where, select }: any) {
        return project(credentials.find((c) => c.id === where.id) ?? null, select);
      },
    },
    courierConnectionCheck: {
      async create({ data }: any) {
        if (options.failCreates) throw new Error("relation \"courier_connection_checks\" does not exist");
        const row = { id: `chk_${state.creates.length + 1}`, ...data };
        state.creates.push(row);
        state.history.push(row);
        return row;
      },
      async findMany({ where = {}, take = 50, skip = 0 }: any = {}) {
        if (options.failReads) throw new Error("relation does not exist");
        return state.history
          .filter((r) => !where.environment || r.environment === where.environment)
          .filter((r) => !where.courierProviderId || r.courierProviderId === where.courierProviderId)
          .slice(skip, skip + take);
      },
      async count({ where = {} }: any = {}) {
        if (options.failReads) throw new Error("relation does not exist");
        return state.history.filter(
          (r) =>
            (!where.environment || r.environment === where.environment) &&
            (!where.courierProviderId || r.courierProviderId === where.courierProviderId),
        ).length;
      },
    },
  };
  return { db, state };
}

function makeAdapter(connection: Record<string, any> | undefined, slug = "pathao") {
  return {
    slug,
    displayName: slug === "redx" ? "RedX" : slug === "steadfast" ? "Steadfast" : "Pathao",
    capabilities: {} as any,
    async fetchLocationPage() {
      return { items: [], nextCheckpoint: null };
    },
    connection,
  } as any;
}

function serviceWith(db: any, adapter: any, extra: Record<string, any> = {}) {
  return createConnectionService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date("2026-11-21T10:00:00.000Z"),
    logger: quiet,
    timeoutMs: 30_000,
    ...extra,
  });
}

function probe(overrides: Record<string, any> = {}) {
  return {
    readOnlyLabel: "city list",
    supportsSandbox: true,
    async issueToken() {
      return { expiresInSeconds: 3600 };
    },
    async readOnly() {
      return { count: 12 };
    },
    ...overrides,
  };
}

// ── Steps: happy path ───────────────────────────────────────────────────────

test("pathao SANDBOX: token, read-only call and host check all pass and are recorded", async () => {
  const provider = makeProvider();
  const credential = makeCredential();
  const { db, state } = createFakeDb({ providers: [provider], credentials: [credential] });
  let issued = 0;
  let read = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        issued += 1;
        return { expiresInSeconds: 3600 };
      },
      async readOnly() {
        read += 1;
        return { count: 64 };
      },
    }),
  );
  const service = serviceWith(db, adapter);

  const result = await service.testConnection({
    provider: provider.id,
    environment: "SANDBOX",
    adminUserId: "admin_1",
  });

  assert.equal(result.ok, true);
  assert.equal(result.message, "Pathao connection is working.");
  assert.deepEqual(
    result.steps.map((s) => [s.step, s.ok, s.skipped]),
    [
      ["TOKEN", true, false],
      ["READ_ONLY_CALL", true, false],
      ["HOST_CHECK", true, false],
    ],
  );
  assert.equal(result.tokenStatus.state, "issued");
  assert.equal(result.tokenStatus.expiresAt, "2026-11-21T11:00:00.000Z");
  assert.equal(result.historyRecorded, true);
  assert.equal(issued, 1);
  assert.equal(read, 1);

  assert.equal(state.creates.length, 3);
  assert.deepEqual(
    state.creates.map((r) => r.step),
    ["TOKEN", "READ_ONLY_CALL", "HOST_CHECK"],
  );
  for (const row of state.creates) {
    assert.equal(row.trigger, "MANUAL_TEST");
    assert.equal(row.environment, "SANDBOX");
    assert.equal(row.credentialId, credential.id);
    assert.equal(row.adminUserId, "admin_1");
    assert.equal(row.courierProviderId, provider.id);
    assert.equal(row.hostCalled, "courier-api-sandbox.pathao.com");
    // Never a token/secret, only fixed wording.
    assert.ok(!JSON.stringify(row).includes("access_token"));
  }
});

test("static-token providers report a not-applicable token step and do not persist it", async () => {
  const provider = makeProvider({ id: "prov_redx", slug: "redx", name: "RedX" });
  const credential = makeCredential({ id: "cred_redx", courierProviderId: "prov_redx" });
  const { db, state } = createFakeDb({ providers: [provider], credentials: [credential] });
  const adapter = makeAdapter(
    {
      readOnlyLabel: "area list",
      supportsSandbox: true,
      async readOnly() {
        return { count: 330 };
      },
    },
    "redx",
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: "redx",
    environment: "SANDBOX",
  });

  assert.equal(result.ok, true);
  assert.equal(result.steps[0].step, "TOKEN");
  assert.equal(result.steps[0].skipped, true);
  assert.equal(result.steps[0].message, "Not applicable: RedX uses a saved token/key.");
  assert.equal(result.tokenStatus.state, "not_applicable");
  assert.deepEqual(
    state.creates.map((r) => r.step),
    ["READ_ONLY_CALL", "HOST_CHECK"],
  );
});

// ── Step 1 failure skips step 2 ─────────────────────────────────────────────

test("a failed token step is AUTH_FAILED and step 2 is skipped with a plain-language reason", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential()],
  });
  let readCalls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        throw new ProviderAuthError("Pathao rejected the token issue request with status 401");
      },
      async readOnly() {
        readCalls += 1;
        return { count: 1 };
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(result.ok, false);
  assert.equal(result.steps[0].category, "AUTH_FAILED");
  assert.equal(
    result.steps[0].message,
    "Pathao rejected the login. Check client ID, client secret, username and password.",
  );
  assert.equal(result.steps[1].step, "READ_ONLY_CALL");
  assert.equal(result.steps[1].skipped, true);
  assert.equal(result.steps[1].message, "Step 2 skipped because no token was issued.");
  assert.equal(result.tokenStatus.state, "not_issued");
  assert.equal(result.tokenStatus.reason, result.steps[0].message);
  assert.equal(result.steps[2].ok, true, "the host check still passes");
  assert.equal(readCalls, 0);
  assert.deepEqual(
    state.creates.map((r) => [r.step, r.ok, r.category]),
    [
      ["TOKEN", false, "AUTH_FAILED"],
      ["HOST_CHECK", true, "OK"],
    ],
  );
});

// ── Token-step 400/422 is bad credentials, not a shape mismatch ────────────

const LOGIN_REJECTED =
  "Pathao rejected the login. Check client ID, client secret, username and password.";

for (const status of [400, 422]) {
  test(`a ${status} on the token step is AUTH_FAILED with the login wording`, () => {
    // Pathao's OAuth endpoint reports invalid_client as 400/422. The live
    // classifier runs before any history row exists, so pin it directly.
    const classified = classifyProviderFailure(
      new ProviderProtocolError(`Pathao token issue failed with status ${status}: Bad Request`),
      { providerLabel: "Pathao", step: "TOKEN" },
    );
    assert.equal(classified.category, "AUTH_FAILED");
    assert.equal(classified.httpStatus, status);
    assert.equal(classified.message, LOGIN_REJECTED);
  });
}

test("the same 400 on a data step is still a shape problem, not a credential one", () => {
  const classified = classifyProviderFailure(
    new ProviderProtocolError("Pathao city list failed with status 400: Bad Request"),
    { providerLabel: "Pathao", step: "READ_ONLY_CALL" },
  );
  assert.equal(classified.category, "SHAPE_MISMATCH");
});

test("a token step that answers 2xx without a token stays SHAPE_MISMATCH", () => {
  const classified = classifyProviderFailure(
    new ProviderProtocolError("Pathao token issue response was missing the access_token field"),
    { providerLabel: "Pathao", step: "TOKEN" },
  );
  assert.equal(classified.category, "SHAPE_MISMATCH");
  assert.match(classified.message, /not the expected shape/);
});

test("a token-step 400 is AUTH_FAILED end to end, step 2 skipped", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential()],
  });
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        throw new ProviderAuthError("Pathao rejected the token issue request with status 400");
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(result.ok, false);
  assert.equal(result.steps[0].step, "TOKEN");
  assert.equal(result.steps[0].category, "AUTH_FAILED");
  assert.equal(result.steps[0].httpStatus, 400);
  assert.equal(result.steps[0].message, LOGIN_REJECTED);
  assert.equal(result.steps[1].skipped, true);
  assert.equal(result.message, LOGIN_REJECTED);
  assert.deepEqual(
    state.creates.map((r) => [r.step, r.ok, r.category]),
    [
      ["TOKEN", false, "AUTH_FAILED"],
      ["HOST_CHECK", true, "OK"],
    ],
  );
});

// ── Category coverage (step 2) ──────────────────────────────────────────────

const failureCases: Array<{
  label: string;
  error: Error;
  category: string;
  httpStatus: number | null;
  message: string;
}> = [
  {
    label: "rate limited with Retry-After",
    error: new ProviderRateLimitError("Pathao rate limit hit during city list", 30_000),
    category: "RATE_LIMITED",
    httpStatus: null,
    message: "Pathao is rate limiting requests. Retry after 30s.",
  },
  {
    label: "timeout",
    error: new ProviderTemporaryError("Pathao city list failed transiently: timeout of 30000ms exceeded"),
    category: "TIMEOUT",
    httpStatus: null,
    message: "Pathao did not answer within 30s. Check the provider's status page and the server's network.",
  },
  {
    label: "network",
    error: new ProviderTemporaryError("Pathao city list failed transiently: connect ECONNREFUSED"),
    category: "NETWORK",
    httpStatus: null,
    message: "Could not reach Pathao. Check DNS, firewall and the server's internet connection.",
  },
  {
    label: "server error",
    error: new ProviderTemporaryError("Pathao city list failed transiently: Request failed with status code 503"),
    category: "SERVER_ERROR",
    httpStatus: 503,
    message: "Pathao returned a server error (HTTP 503). Try again later.",
  },
  {
    label: "shape mismatch",
    error: new ProviderProtocolError("Pathao city list response was not a list"),
    category: "SHAPE_MISMATCH",
    httpStatus: null,
    message: "Pathao answered, but the response was not the expected shape. Check the provider API version.",
  },
  {
    label: "bad url 404",
    error: new ProviderProtocolError("Pathao city list failed with status 404: Not Found"),
    category: "BAD_URL",
    httpStatus: 404,
    message: "The Pathao endpoint was not found (404). Check the base URL on the Providers page.",
  },
];

for (const testCase of failureCases) {
  test(`step 2 ${testCase.label} → ${testCase.category}`, async () => {
    const provider = makeProvider();
    const { db, state } = createFakeDb({
      providers: [provider],
      credentials: [makeCredential()],
    });
    const adapter = makeAdapter(
      probe({
        async readOnly() {
          throw testCase.error;
        },
      }),
    );

    const result = await serviceWith(db, adapter).testConnection({
      provider: provider.id,
      environment: "SANDBOX",
    });

    const step = result.steps.find((s) => s.step === "READ_ONLY_CALL")!;
    assert.equal(result.ok, false);
    assert.equal(step.category, testCase.category);
    assert.equal(step.httpStatus, testCase.httpStatus);
    assert.equal(step.message, testCase.message);
    assert.equal(result.message, testCase.message);
    assert.deepEqual(
      state.creates.map((r) => [r.step, r.ok]),
      [
        ["TOKEN", true],
        ["READ_ONLY_CALL", false],
        ["HOST_CHECK", true],
      ],
    );
  });
}

test("a plain Error wrapper (legacy RedX) is classified without echoing its body", async () => {
  const provider = makeProvider({ id: "prov_redx", slug: "redx", name: "RedX" });
  const { db } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential({ id: "cred_redx", courierProviderId: "prov_redx" })],
  });
  const adapter = makeAdapter(
    {
      readOnlyLabel: "area list",
      supportsSandbox: true,
      async readOnly() {
        throw new Error("RedX get areas failed: Request failed with status code 429");
      },
    },
    "redx",
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: "redx",
    environment: "SANDBOX",
  });
  const step = result.steps.find((s) => s.step === "READ_ONLY_CALL")!;
  assert.equal(step.category, "RATE_LIMITED");
  assert.equal(step.message, "RedX is rate limiting requests. Retry in a moment.");
});

// ── Host check safety ───────────────────────────────────────────────────────

test("a sandbox test refuses a non-allowlisted host before any provider call", async () => {
  const provider = makeProvider({ sandboxBaseUrl: "https://api-hermes.pathao.com" });
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential()],
  });
  let calls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        calls += 1;
        return { expiresInSeconds: 3600 };
      },
      async readOnly() {
        calls += 1;
        return { count: 1 };
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(result.steps[0].skipped, true);
  assert.equal(result.steps[1].skipped, true);
  assert.equal(result.steps[2].step, "HOST_CHECK");
  assert.equal(result.steps[2].category, "BAD_URL");
  assert.match(result.steps[2].message, /not an allowlisted sandbox host/);
  assert.deepEqual(
    state.creates.map((r) => [r.step, r.category]),
    [["HOST_CHECK", "BAD_URL"]],
  );
});

test("a missing sandbox base URL is refused before any call", async () => {
  const provider = makeProvider({ sandboxBaseUrl: null });
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential()],
  });
  let calls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        calls += 1;
        return { expiresInSeconds: 3600 };
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(result.steps[2].category, "BAD_URL");
  assert.equal(state.creates.length, 1);
});

test("steadfast has no sandbox endpoint: SANDBOX is refused before the balance call", async () => {
  const provider = makeProvider({
    id: "prov_steadfast",
    slug: "steadfast",
    name: "Steadfast",
    sandboxBaseUrl: "https://portal.packzy.com/api/v1",
    productionBaseUrl: "https://portal.packzy.com/api/v1",
  });
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [
      makeCredential({
        id: "cred_steadfast",
        courierProviderId: "prov_steadfast",
        apiKey: "present",
      }),
    ],
  });
  let balanceCalls = 0;
  const adapter = makeAdapter(
    {
      readOnlyLabel: "balance check",
      supportsSandbox: false,
      async readOnly() {
        balanceCalls += 1;
        return { count: null };
      },
    },
    "steadfast",
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: "steadfast",
    environment: "SANDBOX",
  });

  assert.equal(result.ok, false);
  assert.equal(balanceCalls, 0);
  assert.equal(result.steps[2].category, "NOT_CONFIGURED");
  assert.match(result.steps[2].message, /no sandbox endpoint/);
  assert.equal(state.creates.length, 1);
});

test("steadfast PRODUCTION reads the balance and records the not-applicable token step only in the response", async () => {
  const provider = makeProvider({
    id: "prov_steadfast",
    slug: "steadfast",
    name: "Steadfast",
    sandboxBaseUrl: "https://portal.packzy.com/api/v1",
    productionBaseUrl: "https://portal.packzy.com/api/v1",
  });
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [
      makeCredential({
        id: "cred_steadfast",
        courierProviderId: "prov_steadfast",
        environment: "PRODUCTION",
      }),
    ],
  });
  let balanceCalls = 0;
  const adapter = makeAdapter(
    {
      readOnlyLabel: "balance check",
      supportsSandbox: false,
      async readOnly() {
        balanceCalls += 1;
        return { count: null };
      },
    },
    "steadfast",
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: "steadfast",
    environment: "PRODUCTION",
    confirmProduction: true,
  });

  assert.equal(result.ok, true);
  assert.equal(balanceCalls, 1);
  assert.equal(result.steps[0].skipped, true);
  assert.deepEqual(
    state.creates.map((r) => [r.step, r.ok]),
    [
      ["READ_ONLY_CALL", true],
      ["HOST_CHECK", true],
    ],
  );
});

test("a PRODUCTION test without the confirm flag is refused before any row or call", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential({ environment: "PRODUCTION" })],
  });
  let calls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        calls += 1;
        return { expiresInSeconds: 3600 };
      },
    }),
  );

  await assert.rejects(
    () =>
      serviceWith(db, adapter).testConnection({
        provider: provider.id,
        environment: "PRODUCTION",
      }),
    (err: any) => err?.code === "PRODUCTION_CONFIRMATION_REQUIRED",
  );
  assert.equal(calls, 0);
  assert.equal(state.creates.length, 0);
});

test("a PRODUCTION test pointed at a sandbox host is refused", async () => {
  const provider = makeProvider({
    productionBaseUrl: "https://courier-api-sandbox.pathao.com",
  });
  const { db } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential({ environment: "PRODUCTION" })],
  });
  const adapter = makeAdapter(probe());

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "PRODUCTION",
    confirmProduction: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.steps[2].category, "BAD_URL");
  assert.match(result.steps[2].message, /is a sandbox host/);
});

// ── Configuration and environment contract ─────────────────────────────────

test("missing credentials produce NOT_CONFIGURED with no provider call", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeDb({ providers: [provider], credentials: [] });
  let calls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        calls += 1;
        return { expiresInSeconds: 3600 };
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.match(result.message, /No active Pathao sandbox credentials/);
  assert.equal(result.tokenStatus.state, "not_issued");
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0].step, null);
  assert.equal(state.creates[0].category, "NOT_CONFIGURED");
});

test("a missing environment is refused (no default to PRODUCTION)", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeDb({ providers: [provider], credentials: [makeCredential()] });
  const adapter = makeAdapter(probe());

  await assert.rejects(
    () => serviceWith(db, adapter).testConnection({ provider: provider.id } as any),
    (err: any) => err?.code === "ENVIRONMENT_REQUIRED",
  );
  assert.equal(state.creates.length, 0);
});

test("an explicit credential from the other environment is refused", async () => {
  const provider = makeProvider();
  const productionCredential = makeCredential({
    id: "cred_prod",
    environment: "PRODUCTION",
  });
  const { db, state } = createFakeDb({
    providers: [provider],
    credentials: [productionCredential],
  });
  const adapter = makeAdapter(probe());

  await assert.rejects(
    () =>
      serviceWith(db, adapter).testConnection({
        provider: provider.id,
        environment: "SANDBOX",
        credentialId: productionCredential.id,
      }),
    (err: any) => err?.code === "ENVIRONMENT_MISMATCH",
  );
  assert.equal(state.creates.length, 0);
});

test("an inactive explicit credential is NOT_CONFIGURED and is not called", async () => {
  const provider = makeProvider();
  const inactive = makeCredential({ id: "cred_inactive", isActive: false });
  const { db } = createFakeDb({ providers: [provider], credentials: [inactive] });
  let calls = 0;
  const adapter = makeAdapter(
    probe({
      async issueToken() {
        calls += 1;
        return { expiresInSeconds: 3600 };
      },
    }),
  );

  const result = await serviceWith(db, adapter).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
    credentialId: inactive.id,
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.match(result.message, /inactive/);
});

test("an unknown provider is a 404 before anything is written", async () => {
  const { db, state } = createFakeDb();
  const adapter = makeAdapter(probe());
  await assert.rejects(
    () =>
      serviceWith(db, adapter).testConnection({
        provider: "nope",
        environment: "SANDBOX",
      }),
    (err: any) => err?.code === "COURIER_PROVIDER_NOT_FOUND",
  );
  assert.equal(state.creates.length, 0);
});

// ── History remains non-fatal while the migration is unapplied ──────────────

test("a missing history table does not fail the test, it only marks historyRecorded=false", async () => {
  const provider = makeProvider();
  const { db } = createFakeDb({
    providers: [provider],
    credentials: [makeCredential()],
    failCreates: true,
  });
  const result = await serviceWith(db, makeAdapter(probe())).testConnection({
    provider: provider.id,
    environment: "SANDBOX",
  });
  assert.equal(result.ok, true);
  assert.equal(result.historyRecorded, false);
});

test("history reads return historyAvailable=false while the table is missing", async () => {
  const { db } = createFakeDb({ failReads: true });
  const data = await serviceWith(db, makeAdapter(probe())).listChecks({
    environment: "SANDBOX",
  });
  assert.deepEqual(data, {
    rows: [],
    total: 0,
    take: 50,
    skip: 0,
    historyAvailable: false,
  });
});

test("history defaults to the last 50 rows, filters by provider and environment, and paginates", async () => {
  const history = Array.from({ length: 60 }, (_, index) => ({
    id: `row_${index}`,
    courierProviderId: "prov_pathao",
    environment: "SANDBOX",
    credentialId: "cred_sandbox",
    checkedAt: new Date(Date.UTC(2026, 10, 21, 10, index)),
    trigger: "MANUAL_TEST",
    step: "TOKEN",
    ok: true,
    category: "OK",
    httpStatus: null,
    latencyMs: index,
    hostCalled: "courier-api-sandbox.pathao.com",
    message: "Token issued.",
    adminUserId: "admin_1",
  })).concat([
    {
      id: "other_env",
      courierProviderId: "prov_pathao",
      environment: "PRODUCTION",
      credentialId: "cred_prod",
      checkedAt: new Date(),
      trigger: "MANUAL_TEST",
      step: "TOKEN",
      ok: true,
      category: "OK",
      httpStatus: null,
      latencyMs: 1,
      hostCalled: "api-hermes.pathao.com",
      message: "Token issued.",
      adminUserId: "admin_1",
    },
  ]);
  const { db } = createFakeDb({ history });
  const service = serviceWith(db, makeAdapter(probe()));

  const page = await service.listChecks({ environment: "SANDBOX", providerId: "prov_pathao" });
  assert.equal(page.take, 50);
  assert.equal(page.total, 60);
  assert.equal(page.rows.length, 50);
  assert.equal(page.historyAvailable, true);

  const second = await service.listChecks({
    environment: "SANDBOX",
    providerId: "prov_pathao",
    take: 5,
    skip: 55,
  });
  assert.equal(second.rows.length, 5);
});

// ── Sync run-level history ──────────────────────────────────────────────────

function runRow(overrides: Record<string, any> = {}) {
  return {
    id: "run_1",
    courierProviderId: "prov_pathao",
    status: "COMPLETED",
    environment: "SANDBOX",
    initiatedBy: "admin_1",
    totalFetched: 120,
    totalCreated: 4,
    totalUpdated: 2,
    totalDeactivated: 1,
    totalFailed: 0,
    lastError: null,
    ...overrides,
  };
}

test("one SYNC history row is written per run, not per request", async () => {
  const { db, state } = createFakeDb({
    credentials: [makeCredential()],
  });
  const recorded = await recordSyncRunCheck({
    db,
    run: runRow(),
    providerLabel: "Pathao",
    now: () => new Date("2026-11-21T12:00:00.000Z"),
  });

  assert.equal(recorded, true);
  assert.equal(state.creates.length, 1);
  const row = state.creates[0];
  assert.equal(row.trigger, "SYNC");
  assert.equal(row.step, null);
  assert.equal(row.ok, true);
  assert.equal(row.category, "OK");
  assert.equal(row.credentialId, "cred_sandbox");
  assert.equal(row.adminUserId, "admin_1");
  assert.match(row.message, /120 fetched/);
});

test("a failed sync row is classified from the stored error without echoing it", async () => {
  const { db, state } = createFakeDb({
    credentials: [makeCredential()],
  });
  await recordSyncRunCheck({
    db,
    run: runRow({
      status: "FAILED",
      lastError: "Pathao rejected the city list request with status 401 — check the saved credentials",
      totalFetched: 0,
      totalFailed: 1,
    }),
    providerLabel: "Pathao",
  });
  assert.equal(state.creates.length, 1);
  assert.equal(state.creates[0].ok, false);
  assert.equal(state.creates[0].category, "AUTH_FAILED");
  assert.ok(!state.creates[0].message.includes("check the saved credentials"));
});

test("a cancelled run writes no row; a missing table never throws", async () => {
  const { db, state } = createFakeDb();
  const cancelled = await recordSyncRunCheck({
    db,
    run: runRow({ status: "CANCELLED" }),
    providerLabel: "Pathao",
  });
  assert.equal(cancelled, true);
  assert.equal(state.creates.length, 0);

  const { db: failing } = createFakeDb({ failCreates: true });
  const recorded = await recordSyncRunCheck({
    db: failing,
    run: runRow(),
    providerLabel: "Pathao",
    logger: quiet,
  });
  assert.equal(recorded, false);
});

// ── Classifier is shared ────────────────────────────────────────────────────

test("classifyProviderFailure is the single classifier used by manual tests", () => {
  const classified = classifyProviderFailure(
    new ProviderRateLimitError("rate limit", 2000),
    { providerLabel: "Pathao", step: "READ_ONLY_CALL" },
  );
  assert.deepEqual(classified, {
    category: "RATE_LIMITED",
    httpStatus: null,
    retryAfterMs: 2000,
    message: "Pathao is rate limiting requests. Retry after 2s.",
  });
});
