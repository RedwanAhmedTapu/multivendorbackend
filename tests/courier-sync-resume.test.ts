// tests/courier-sync-resume.test.ts
//
// Phase 1 — interruption, checkpointing and resume.
//   · a failed page does not advance the checkpoint
//   · resume continues from the last committed batch
//   · no duplicate inventory rows after resume
//   · re-running a completed sync creates nothing
//
// DB-free and network-free (in-memory Prisma stand-in).
//   npx tsx --test tests/courier-sync-resume.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { ProviderProtocolError } from "../src/modules/courier/providers/adapter.types.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  createFakeSyncDb,
  location,
  makeAdapter,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

function buildService(db: any, adapter: any, overrides: Record<string, any> = {}) {
  return createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
    ...overrides,
  });
}

test("interrupted sync keeps its checkpoint and resumes without duplicates", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  let failPageThree = true;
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
      locationPagination: "PAGE",
      locationIdentity: "STABLE_PROVIDER_ID",
    },
    async fetchLocationPage({ checkpoint }: any) {
      const page = (checkpoint as any)?.page ?? 1;
      if (page === 1) {
        return { items: [location("a1"), location("a2")], nextCheckpoint: { page: 2 } };
      }
      if (page === 2) {
        return { items: [location("a3"), location("a4")], nextCheckpoint: { page: 3 } };
      }
      if (failPageThree) throw new ProviderProtocolError("provider returned malformed page 3");
      return { items: [location("a5")], nextCheckpoint: null };
    },
  };

  const service = buildService(db, adapter);

  const failed = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.totalFetched, 4);
  assert.equal(failed.totalCreated, 4);
  // The checkpoint points at the failed page, not past it.
  assert.deepEqual(failed.currentCheckpoint, { page: 3 });
  assert.equal(state.locations.length, 4);
  assert.equal(failed.resumable, true);
  const batchesAfterFailure = state.batches.length;
  assert.equal(batchesAfterFailure, 3);

  failPageThree = false;
  const resumed = await service.resumeRun(failed.id, "SANDBOX");
  assert.equal(resumed.status, "COMPLETED");
  assert.equal(resumed.totalCreated, 5);
  assert.equal(resumed.totalFetched, 5);
  assert.equal(resumed.resumable, false);
  assert.equal(state.locations.length, 5);
  assert.deepEqual(
    state.locations.map((l: any) => l.externalId).sort(),
    ["a1", "a2", "a3", "a4", "a5"],
  );
  // Batch numbering continued instead of restarting at 1.
  assert.deepEqual(
    state.batches.map((b: any) => b.batchNumber),
    [1, 2, 3, 4],
  );
  assert.equal(state.batches[2].status, "FAILED");
  assert.equal(state.batches[3].status, "COMPLETED");
});

test("re-running a completed sync updates nothing and creates no duplicates", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  const adapter = makeAdapter("pathao", [
    { items: [location("b1"), location("b2")], nextCheckpoint: { page: 2 } },
    { items: [location("b3")], nextCheckpoint: null },
  ]);
  const service = buildService(db, adapter);

  const first = await service.startSync({ provider: "pathao", environment: "SANDBOX" });
  assert.equal(first.status, "COMPLETED");
  assert.equal(first.totalCreated, 3);
  assert.equal(state.locations.length, 3);

  const second = await service.startSync({ provider: "pathao", environment: "SANDBOX" });
  assert.equal(second.status, "COMPLETED");
  assert.equal(second.totalCreated, 0);
  assert.equal(second.totalUpdated, 0);
  assert.equal(second.totalUnchanged, 3);
  assert.equal(state.locations.length, 3);
  assert.notEqual(first.id, second.id);
});

test("a changed provider row counts as updated, not created", async () => {
  const provider = makeProvider({ slug: "redx" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  let name = "Old Name";
  const adapter = makeAdapter("redx", [{ items: [], nextCheckpoint: null }]);
  adapter.fetchLocationPage = async () => ({
    items: [{ externalId: "r1", level: "THANA", name, areaName: name }],
    nextCheckpoint: null,
  });

  const service = buildService(db, adapter);
  const first = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.equal(first.totalCreated, 1);

  name = "New Name";
  const second = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.equal(second.totalUpdated, 1);
  assert.equal(second.totalCreated, 0);
  assert.equal(state.locations.length, 1);
  assert.equal(state.locations[0].name, "New Name");
});
