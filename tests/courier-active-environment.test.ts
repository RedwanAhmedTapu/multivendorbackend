// tests/courier-active-environment.test.ts
//
// The ONE live courier environment and its admin switch, DB-free.
//   - precedence: server flag FORCES Sandbox; otherwise the stored setting;
//     missing / invalid / unreadable resolves Sandbox (never Production);
//     the literal server value "production" is ignored;
//   - switching to PRODUCTION needs the exact phrase and a passing readiness
//     checklist; switching back to SANDBOX needs neither;
//   - the setting write and its audit_logs row commit in the SAME transaction;
//   - a running location sync blocks the switch;
//   - checkout quote resolution threads one environment into live + stored;
//   - no shared lookup keeps a PRODUCTION default.
// No network, no DB writes: Prisma delegates are in-memory fakes.
// Run with:
//   npx tsx --test tests/courier-active-environment.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import courierService from "../src/services/courier.service.ts";
import {
  ACTIVE_ENVIRONMENT_SETTING_KEY,
  PRODUCTION_CONFIRM_PHRASE,
  getActiveEnvironment,
  resetActiveEnvironmentCacheForTests,
  setActiveEnvironmentReaderForTests,
  switchActiveEnvironment,
} from "../src/modules/courier/active-environment.ts";

const NOW = new Date("2026-11-21T10:00:00.000Z");
const ORIGINAL_FLAG = process.env.COURIER_BOOKING_ENV;

interface FakeOptions {
  providers?: { id: string; name: string }[];
  credentialCounts?: Record<string, number>;
  checks?: Record<string, { ok: boolean; checkedAt: Date } | null>;
  mappingCount?: number;
  pickupCount?: number;
  runningSync?: { id: string } | null;
  existingSetting?: string | null;
}

const READY: FakeOptions = {
  providers: [{ id: "P1", name: "Pathao" }],
  credentialCounts: { P1: 1 },
  checks: { P1: { ok: true, checkedAt: new Date(NOW.getTime() - 60_000) } },
  mappingCount: 5,
  pickupCount: 2,
};

function fakeDb(opts: FakeOptions = {}) {
  const writes: string[] = [];
  const audits: any[] = [];
  let storedValue = opts.existingSetting ?? null;

  const db: any = {
    courierProviders: { findMany: async () => opts.providers ?? [] },
    courierCredential: {
      count: async ({ where }: any) => opts.credentialCounts?.[where.courierProviderId] ?? 0,
    },
    courierConnectionCheck: {
      findFirst: async ({ where }: any) => opts.checks?.[where.courierProviderId] ?? null,
    },
    courierServicableAreas: { count: async () => opts.mappingCount ?? 0 },
    warehouseCourierPickup: { count: async () => opts.pickupCount ?? 0 },
    courierSyncRun: { findFirst: async () => opts.runningSync ?? null },
    platformSettings: {
      findUnique: async () =>
        storedValue === null ? null : { key: ACTIVE_ENVIRONMENT_SETTING_KEY, value: storedValue },
      upsert: async ({ update }: any) => {
        writes.push(`setting:${update.value}`);
        storedValue = update.value;
        return { key: ACTIVE_ENVIRONMENT_SETTING_KEY, value: storedValue };
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        writes.push(`audit:${data.newData.environment}`);
        audits.push(data);
        return { id: "AUD1", ...data };
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      writes.push("tx:begin");
      const result = await fn(db);
      writes.push("tx:commit");
      return result;
    },
  };

  return {
    db,
    writes,
    audits,
    get storedValue() {
      return storedValue;
    },
  };
}

function resetState() {
  setActiveEnvironmentReaderForTests(null);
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

test("missing setting → SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => null);
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
  assert.equal(state.forcedByServer, false);
});

test("stored PRODUCTION → PRODUCTION / SETTING", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "PRODUCTION");
  assert.equal(state.reason, "SETTING");
});

test("server flag forces SANDBOX even when the setting says PRODUCTION", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  await withServerFlag("sandbox", async () => {
    const state = await getActiveEnvironment({ forceRefresh: true });
    assert.equal(state.environment, "SANDBOX");
    assert.equal(state.reason, "FORCED_BY_SERVER");
    assert.equal(state.forcedByServer, true);
  });
});

test('server value "production" is ignored (only "sandbox" binds)', async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "SANDBOX" }));
  await withServerFlag("production", async () => {
    const state = await getActiveEnvironment({ forceRefresh: true });
    assert.equal(state.environment, "SANDBOX");
    assert.equal(state.reason, "SETTING");
    assert.equal(state.forcedByServer, false);
  });
});

test("invalid stored value → SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "STAGING" }));
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
});

test("an unreadable setting → SANDBOX / DEFAULT", async () => {
  setActiveEnvironmentReaderForTests(async () => {
    throw new Error("platform_settings unreadable");
  });
  const state = await getActiveEnvironment({ forceRefresh: true });
  assert.equal(state.environment, "SANDBOX");
  assert.equal(state.reason, "DEFAULT");
});

// ==================== SWITCH VALIDATION ====================

test("an unknown target is rejected without touching the database", async () => {
  const fake = fakeDb({ ...READY, existingSetting: "SANDBOX" });
  await assert.rejects(
    switchActiveEnvironment({ environment: "STAGING" }, fake.db, NOW),
    (e: any) => {
      assert.equal(e.code, "INVALID_ENVIRONMENT");
      assert.equal(e.statusCode, 400);
      return true;
    },
  );
  assert.equal(fake.writes.length, 0);
});

test("PRODUCTION needs the exact confirm phrase", async () => {
  for (const phrase of [undefined, "", "production", " PRODUCTION "]) {
    const fake = fakeDb({ ...READY, existingSetting: "SANDBOX" });
    await assert.rejects(
      switchActiveEnvironment({ environment: "PRODUCTION", confirmPhrase: phrase }, fake.db, NOW),
      (e: any) => {
        assert.equal(e.code, "CONFIRM_PHRASE_REQUIRED");
        assert.equal(e.statusCode, 400);
        return true;
      },
    );
    assert.equal(fake.writes.length, 0, `no write for phrase ${JSON.stringify(phrase)}`);
  }
});

test("a failing readiness checklist blocks the switch and returns the checklist", async () => {
  const fake = fakeDb({
    providers: [
      { id: "P1", name: "Pathao" },
      { id: "P2", name: "RedX" },
    ],
    existingSetting: "SANDBOX",
  });
  await assert.rejects(
    switchActiveEnvironment(
      { environment: "PRODUCTION", confirmPhrase: PRODUCTION_CONFIRM_PHRASE },
      fake.db,
      NOW,
    ),
    (e: any) => {
      assert.equal(e.code, "READINESS_FAILED");
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /PRODUCTION is not ready/);
      assert.ok(Array.isArray(e.checklist));
      const failed = e.checklist.filter((item: any) => !item.ok).map((item: any) => item.key).sort();
      assert.deepEqual(failed, ["connection", "credentials", "mapping", "pickup"]);
      const credentials = e.checklist.find((item: any) => item.key === "credentials");
      assert.match(credentials.detail, /Pathao/);
      assert.match(credentials.detail, /RedX/);
      return true;
    },
  );
  assert.equal(fake.writes.length, 0);
});

test("a connection test older than 24 hours fails readiness", async () => {
  const fake = fakeDb({
    ...READY,
    checks: { P1: { ok: true, checkedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) } },
    existingSetting: "SANDBOX",
  });
  await assert.rejects(
    switchActiveEnvironment(
      { environment: "PRODUCTION", confirmPhrase: PRODUCTION_CONFIRM_PHRASE },
      fake.db,
      NOW,
    ),
    (e: any) => {
      assert.equal(e.code, "READINESS_FAILED");
      const connection = e.checklist.find((item: any) => item.key === "connection");
      assert.equal(connection.ok, false);
      assert.match(connection.detail, /older than 24 hours/);
      return true;
    },
  );
});

test("the server flag blocks PRODUCTION readiness with the exact message", async () => {
  await withServerFlag("sandbox", async () => {
    const fake = fakeDb(READY);
    await assert.rejects(
      switchActiveEnvironment(
        { environment: "PRODUCTION", confirmPhrase: PRODUCTION_CONFIRM_PHRASE },
        fake.db,
        NOW,
      ),
      (e: any) => {
        assert.equal(e.code, "READINESS_FAILED");
        const item = e.checklist.find((entry: any) => entry.key === "server_flag");
        assert.equal(item.ok, false);
        assert.equal(
          item.detail,
          "server flag COURIER_BOOKING_ENV=sandbox is set; remove it and restart first",
        );
        return true;
      },
    );
    assert.equal(fake.writes.length, 0);
  });
});

// ==================== SWITCH COMMIT + AUDIT ====================

test("a passing switch writes the setting and the audit in the same transaction", async () => {
  const fake = fakeDb({ ...READY, existingSetting: "SANDBOX" });
  setActiveEnvironmentReaderForTests(async () => ({ value: fake.storedValue }));

  const result = await switchActiveEnvironment(
    {
      environment: "PRODUCTION",
      confirmPhrase: PRODUCTION_CONFIRM_PHRASE,
      actorId: "ADMIN1",
      ipAddress: "10.0.0.1",
      userAgent: "node-test",
    },
    fake.db,
    NOW,
  );

  assert.equal(result.changed, true);
  assert.equal(result.state.environment, "PRODUCTION");
  assert.equal(result.state.reason, "SETTING");
  assert.equal(result.previousEnvironment, "SANDBOX");
  assert.equal(result.auditId, "AUD1");
  assert.equal(fake.storedValue, "PRODUCTION");
  assert.deepEqual(fake.writes, [
    "tx:begin",
    "setting:PRODUCTION",
    "audit:PRODUCTION",
    "tx:commit",
  ], "setting and audit commit together");

  const audit = fake.audits[0];
  assert.equal(audit.action, "COURIER_ACTIVE_ENVIRONMENT_CHANGED");
  assert.equal(audit.entity, "courier_active_environment");
  assert.equal(audit.entityId, ACTIVE_ENVIRONMENT_SETTING_KEY);
  assert.deepEqual(audit.oldData, { environment: "SANDBOX" });
  assert.deepEqual(audit.newData, { environment: "PRODUCTION", reason: "SETTING" });
  assert.equal(audit.userId, "ADMIN1");
  assert.equal(audit.ipAddress, "10.0.0.1");
  assert.equal(audit.userAgent, "node-test");
});

test("switching back to SANDBOX needs no phrase and is audited", async () => {
  const fake = fakeDb({ ...READY, existingSetting: "PRODUCTION" });
  setActiveEnvironmentReaderForTests(async () => ({ value: fake.storedValue }));

  const result = await switchActiveEnvironment(
    { environment: "SANDBOX", actorId: "ADMIN1" },
    fake.db,
    NOW,
  );

  assert.equal(result.changed, true);
  assert.equal(result.readiness, null, "no readiness gate on the way back");
  assert.equal(fake.storedValue, "SANDBOX");
  assert.deepEqual(fake.audits[0].oldData, { environment: "PRODUCTION" });
  assert.equal(fake.audits[0].newData.environment, "SANDBOX");
});

test("a running location sync blocks the switch", async () => {
  const fake = fakeDb({ ...READY, existingSetting: "SANDBOX", runningSync: { id: "SYNC1" } });
  await assert.rejects(
    switchActiveEnvironment(
      { environment: "PRODUCTION", confirmPhrase: PRODUCTION_CONFIRM_PHRASE },
      fake.db,
      NOW,
    ),
    (e: any) => {
      assert.equal(e.code, "SYNC_RUNNING");
      assert.equal(e.statusCode, 409);
      return true;
    },
  );
  assert.equal(fake.writes.length, 0);
});

test("switching to the value already active is a no-op with no audit", async () => {
  const fake = fakeDb({ ...READY, existingSetting: "PRODUCTION" });
  setActiveEnvironmentReaderForTests(async () => ({ value: fake.storedValue }));

  const result = await switchActiveEnvironment(
    { environment: "PRODUCTION", confirmPhrase: PRODUCTION_CONFIRM_PHRASE },
    fake.db,
    NOW,
  );

  assert.equal(result.changed, false);
  assert.equal(result.previousEnvironment, "PRODUCTION");
  assert.equal(result.auditId, null);
  assert.equal(fake.audits.length, 0);
  assert.deepEqual(fake.writes, ["tx:begin", "tx:commit"]);
});

// ==================== QUOTE USES THE SAME ENVIRONMENT ====================

async function withQuoteStubs<T>(fn: (seen: string[]) => Promise<T>): Promise<T> {
  const seen: string[] = [];
  const service = courierService as any;
  const originalLive = service.getLowestLiveDeliveryCharge;
  const originalStored = service.getLowestStoredDeliveryCharge;
  service.getLowestLiveDeliveryCharge = async (...args: any[]) => {
    seen.push(`live:${args[3]}`);
    throw new Error("No courier available for this delivery route");
  };
  service.getLowestStoredDeliveryCharge = async (...args: any[]) => {
    seen.push(`stored:${args[3]}`);
    return { charge: 100, courierProviderId: "P1", courierName: "Pathao" };
  };
  try {
    return await fn(seen);
  } finally {
    service.getLowestLiveDeliveryCharge = originalLive;
    service.getLowestStoredDeliveryCharge = originalStored;
  }
}

test("checkout quote threads the active PRODUCTION into live and stored lookups", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  await withQuoteStubs(async (seen) => {
    const quote = await courierService.getLowestDeliveryQuote([], "LOC", 1);
    assert.equal(quote.charge, 100);
    assert.deepEqual(seen, ["live:PRODUCTION", "stored:PRODUCTION"]);
  });
});

test("checkout quote never falls back to PRODUCTION: a missing setting quotes SANDBOX", async () => {
  setActiveEnvironmentReaderForTests(async () => null);
  await withQuoteStubs(async (seen) => {
    await courierService.getLowestDeliveryQuote([], "LOC", 1);
    assert.deepEqual(seen, ["live:SANDBOX", "stored:SANDBOX"]);
  });
});

test("an explicit environment overrides the stored setting for both quote layers", async () => {
  setActiveEnvironmentReaderForTests(async () => ({ value: "PRODUCTION" }));
  await withQuoteStubs(async (seen) => {
    await courierService.getLowestDeliveryQuote([], "LOC", 1, "SANDBOX");
    assert.deepEqual(seen, ["live:SANDBOX", "stored:SANDBOX"]);
  });
});

// ==================== NO LOOKUP DEFAULTS TO PRODUCTION ====================

test("shared lookups require the environment and the old flag helper is gone", async () => {
  const src = await fs.readFile(
    new URL("../src/services/courier.service.ts", import.meta.url),
    "utf8",
  );

  assert.equal(src.includes("courierBookingEnvironment"), false, "old PRODUCTION-default helper removed");

  // Each shared lookup declares a REQUIRED environment parameter (no default).
  assert.match(src, /async getCourierServiceableArea\([\s\S]*?environment: ActiveEnvironment,/);
  assert.match(src, /async getPickupServiceableArea\([\s\S]*?environment: ActiveEnvironment,/);
  assert.match(src, /async resolveWarehousePickup\([\s\S]*?environment: ActiveEnvironment\s*\)/);

  // The 3-argument warehouse lookup (the old PRODUCTION-default call shape) is gone.
  assert.equal(
    /resolveWarehousePickup\(provider\.id, provider\.name, warehouseId\)/.test(src),
    false,
  );
  assert.equal(
    /async getLowestDeliveryQuote\([\s\S]*?environment: ActiveEnvironment \| string \| null = 'PRODUCTION'/.test(src),
    false,
  );
});
