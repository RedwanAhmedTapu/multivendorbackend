// tests/courier-sync-retry.test.ts
//
// Phase 1 — retry policy, rate limits, timeouts and per-item failures.
//   · transient provider errors retry with exponential backoff
//   · a rate-limit error honours the provider's retry-after
//   · a protocol error is not retried and never advances the checkpoint
//   · a hung provider call times out and is retried
//   · one bad row does not fail the whole batch
//
//   npx tsx --test tests/courier-sync-retry.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import {
  ProviderProtocolError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "../src/modules/courier/providers/adapter.types.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  createFakeSyncDb,
  location,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

const caps = {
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
  locationPagination: "PAGE",
  locationIdentity: "STABLE_PROVIDER_ID",
};

function serviceWith(db: any, adapter: any, sleeps: number[], extra: Record<string, any> = {}) {
  return createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
    ...extra,
  });
}

test("transient failures retry with exponential backoff, then succeed", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const sleeps: number[] = [];

  let attempts = 0;
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      attempts += 1;
      if (attempts < 3) throw new ProviderTemporaryError("connection reset");
      return { items: [location("e1")], nextCheckpoint: null };
    },
  };

  const service = serviceWith(db, adapter, sleeps, { retryBaseDelayMs: 50 });
  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "COMPLETED");
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [50, 100]);
  assert.equal(state.locations.length, 1);
});

test("a rate-limit error waits exactly as long as the provider asked", async () => {
  const provider = makeProvider({ slug: "redx" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const sleeps: number[] = [];

  let attempts = 0;
  const adapter = {
    slug: "redx",
    displayName: "RedX",
    capabilities: caps,
    async fetchLocationPage() {
      attempts += 1;
      if (attempts === 1) throw new ProviderRateLimitError("too many requests", 1234);
      return { items: [], nextCheckpoint: null };
    },
  };

  const service = serviceWith(db, adapter, sleeps);
  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "COMPLETED");
  assert.deepEqual(sleeps, [1234]);
});

test("a protocol error is not retried and the checkpoint is not advanced", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const sleeps: number[] = [];

  let attempts = 0;
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      attempts += 1;
      throw new ProviderProtocolError("response was not a list");
    },
  };

  const service = serviceWith(db, adapter, sleeps);
  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "FAILED");
  assert.equal(attempts, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(run.currentCheckpoint, null);
  assert.match(String(run.lastError), /not a list/);
  assert.equal(state.batches.length, 1);
  assert.equal(state.batches[0].status, "FAILED");
});

test("a hung provider call times out and is retried", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const sleeps: number[] = [];

  let attempts = 0;
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { items: [], nextCheckpoint: null };
    },
  };

  const service = serviceWith(db, adapter, sleeps, {
    pageTimeoutMs: 10,
    maxAttemptsPerPage: 2,
    retryBaseDelayMs: 5,
  });
  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "FAILED");
  assert.equal(attempts, 2);
  assert.match(String(run.lastError), /timed out/);
});

test("a single bad row is recorded without failing the batch", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  const originalCreate = db.courierProviderLocation.create;
  db.courierProviderLocation.create = async (args: any) => {
    if (args.data.externalId === "x2") throw new Error("row rejected by database");
    return originalCreate(args);
  };

  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      return {
        items: [location("x1"), location("x2"), location("x3")],
        nextCheckpoint: null,
      };
    },
  };

  const service = serviceWith(db, adapter, []);
  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });

  assert.equal(run.status, "COMPLETED");
  assert.equal(run.totalCreated, 2);
  assert.equal(run.totalFailed, 1);
  assert.equal(state.locations.length, 2);
  assert.equal(state.batches[0].status, "COMPLETED");
  assert.equal(state.batches[0].errorCount, 1);
  assert.equal(state.batches[0].errors[0].externalId, "x2");
});
