// tests/courier-sync-concurrency.test.ts
//
// Phase 1 — concurrent-run protection and cancellation.
//   · a second start for the same provider/resource is refused with a 409
//   · the database unique-index collision is converted to the same 409
//   · after the first run finishes, a new run is allowed
//   · a run cancelled mid-flight stops at the next checkpoint
//
//   npx tsx --test tests/courier-sync-concurrency.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import { SyncConflictError } from "../src/modules/courier/sync/sync.types.ts";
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("a second concurrent start is refused while the first is running", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstPage = true;

  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      if (firstPage) {
        firstPage = false;
        await gate;
      }
      return { items: [location("c1")], nextCheckpoint: null };
    },
  };

  const service = createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: true,
  });

  const first = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  await waitFor(() => state.runs.length === 1);

  await assert.rejects(
    () => service.startSync({ provider: provider.id, environment: "SANDBOX" }),
    (err: unknown) => err instanceof SyncConflictError && err.runId === first.id,
  );

  release();
  await waitFor(() => state.runs[0].status === "COMPLETED");

  // Now a fresh run is allowed.
  const next = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.notEqual(next.id, first.id);
  await waitFor(() => state.runs.filter((r: any) => r.status === "COMPLETED").length === 2);
});

test("the database unique index collision surfaces as the same 409", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });

  const originalCreate = db.courierSyncRun.create;
  let thrown = false;
  db.courierSyncRun.create = async () => {
    if (!thrown) {
      thrown = true;
      const err: any = new Error("Unique constraint failed");
      err.code = "P2002";
      throw err;
    }
    return originalCreate({ data: {} });
  };

  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      return { items: [], nextCheckpoint: null };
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

  await assert.rejects(
    () => service.startSync({ provider: provider.id, environment: "SANDBOX" }),
    (err: unknown) => err instanceof SyncConflictError,
  );
});

test("cancelling mid-flight stops at the next checkpoint and stays resumable", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage({ checkpoint }: any) {
      const page = (checkpoint as any)?.page ?? 1;
      const next = page < 3 ? { page: page + 1 } : null;
      // Simulate an operator cancelling while page 2 is in flight.
      if (page === 2) state.runs[0].status = "CANCELLED";
      return { items: [location(`d${page}`)], nextCheckpoint: next };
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
  assert.equal(run.status, "CANCELLED");
  assert.equal(run.resumable, true);
  // Page 2 committed before the cancellation was observed at the next loop.
  assert.deepEqual(run.currentCheckpoint, { page: 3 });
  assert.equal(state.locations.length, 2);
});

test("a completed run cannot be resumed", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      return { items: [], nextCheckpoint: null };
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
  await assert.rejects(
    () => service.resumeRun(run.id),
    (err: any) => err?.code === "SYNC_RUN_NOT_RESUMABLE",
  );
});
