// tests/courier-sync-capabilities.test.ts
//
// Phase 1 — capability enforcement and service guards.
//   · Steadfast can never start a location sync, and its adapter is never called
//   · a sync with no explicit environment is refused (no PRODUCTION default)
//   · capability flags come from the adapter, not from courier_providers
//   · provider/resource mismatches fail loudly
//
//   npx tsx --test tests/courier-sync-capabilities.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, createDefaultAdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { CapabilityNotSupportedError } from "../src/modules/courier/providers/adapter.types.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  createFakeSyncDb,
  makeAdapter,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

function serviceWith(db: any, registry: AdapterRegistry, extra: Record<string, any> = {}) {
  return createSyncService({
    db,
    registry,
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
    ...extra,
  });
}

test("steadfast location sync is refused before any provider call or run row", async () => {
  const provider = makeProvider({ slug: "steadfast", name: "Steadfast" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  let called = false;
  const steadfast = {
    slug: "steadfast",
    displayName: "Steadfast",
    capabilities: {
      supportsLocationSync: false,
      supportsStoreSync: false,
      supportsLiveQuote: false,
      supportsPricingRules: true,
      supportsBooking: true,
      supportsTracking: true,
      supportsWebhook: false,
      supportsCancellation: false,
      supportsReturnShipment: true,
      locationSyncStrategy: "NONE",
      locationPagination: "NONE",
      locationIdentity: "NONE",
    },
    async fetchLocationPage() {
      called = true;
      throw new Error("must not be called");
    },
  };

  const service = serviceWith(db, new AdapterRegistry([steadfast]));
  await assert.rejects(
    () => service.startSync({ provider: "steadfast", environment: "SANDBOX" }),
    (err: unknown) =>
      err instanceof CapabilityNotSupportedError && err.capability === "supportsLocationSync",
  );

  assert.equal(called, false);
  assert.equal(state.runs.length, 0);
});

test("a sync with no explicit environment is refused before any run row exists", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }]);
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  await assert.rejects(
    () => service.startSync({ provider: provider.id } as any),
    (err: any) => err?.code === "ENVIRONMENT_REQUIRED",
  );
  assert.equal(state.runs.length, 0);
});

test("an invalid environment is refused instead of defaulting to PRODUCTION", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }]);
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  await assert.rejects(
    () => service.startSync({ provider: provider.id, environment: "prod" as any }),
    (err: any) => err?.code === "ENVIRONMENT_REQUIRED",
  );
  assert.equal(state.runs.length, 0);
});

test("adapter capabilities win over stale database boolean columns", () => {
  const registry = createDefaultAdapterRegistry({ pathao: {} as any, redx: {} as any });
  const matrix = registry.capabilityMatrix();
  const pathao = matrix.find((m) => m.slug === "pathao")!;
  const steadfast = matrix.find((m) => m.slug === "steadfast")!;

  // Every courier_providers row has supportsWebhook=false in the live database,
  // yet Pathao/RedX webhooks are live — proof the columns are not authoritative.
  assert.equal(pathao.capabilities.supportsWebhook, true);
  assert.equal(pathao.capabilities.supportsLocationSync, true);
  assert.equal(steadfast.capabilities.supportsLocationSync, false);
  assert.equal(steadfast.capabilities.supportsLiveQuote, false);
  assert.equal(steadfast.capabilities.supportsReturnShipment, true);
});

test("store sync is refused when the adapter does not support it", async () => {
  const provider = makeProvider({ slug: "areas-only" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("areas-only", [{ items: [], nextCheckpoint: null }], {
    capabilities: { supportsStoreSync: false },
  });

  const service = serviceWith(db, new AdapterRegistry([adapter]));
  await assert.rejects(
    () => service.startSync({ provider: provider.id, syncType: "STORES", environment: "SANDBOX" }),
    (err: unknown) => err instanceof CapabilityNotSupportedError && err.capability === "supportsStoreSync",
  );
});

test("unknown provider and unknown run produce typed errors", async () => {
  const { db } = createFakeSyncDb({ providers: [] });
  const service = serviceWith(db, new AdapterRegistry([]));

  await assert.rejects(
    () => service.startSync({ provider: "nope", environment: "SANDBOX" }),
    (err: any) => err?.code === "NO_PROVIDER_ADAPTER",
  );
  await assert.rejects(
    () => service.cancelRun("missing"),
    (err: any) => err?.code === "SYNC_RUN_NOT_FOUND",
  );
  await assert.rejects(
    () => service.getRun("missing"),
    (err: any) => err?.code === "SYNC_RUN_NOT_FOUND",
  );
});
