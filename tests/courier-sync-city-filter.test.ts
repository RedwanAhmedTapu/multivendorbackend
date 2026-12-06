// tests/courier-sync-city-filter.test.ts
//
// Optional Pathao city filter on a location sync:
//   · only the selected cities get zone/area requests
//   · the filter is stored in the run's checkpoint JSON (no schema change) so
//     a resume keeps it
//   · malformed or empty cityIds are rejected before a run row exists
//   · the modal's city options come from the synced catalogue, or one
//     read-only provider request when nothing is synced yet
//
// DB-free and network-free (in-memory Prisma stand-in, fake transport).
//   npx tsx --test tests/courier-sync-city-filter.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { createPathaoAdapter } from "../src/modules/courier/providers/pathao.adapter.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  createFakeSyncDb,
  makeAdapter,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

function buildService(db: any, registry: AdapterRegistry, extra: Record<string, any> = {}) {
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

function makeTransport() {
  const calls: string[] = [];
  const transport = {
    calls,
    async pathaoGetCities() {
      calls.push("cities");
      return {
        data: {
          data: [
            { city_id: 1, city_name: "Dhaka" },
            { city_id: 2, city_name: "Khulna" },
          ],
        },
      };
    },
    async pathaoGetZones(_providerId: string, cityId: number) {
      calls.push(`zones:${cityId}`);
      return {
        data: {
          data:
            cityId === 1
              ? [
                  { zone_id: 10, zone_name: "Gulshan" },
                  { zone_id: 11, zone_name: "Mirpur" },
                ]
              : [{ zone_id: 20, zone_name: "Sonadanga" }],
        },
      };
    },
    async pathaoGetAreas(_providerId: string, zoneId: number) {
      calls.push(`areas:${zoneId}`);
      return {
        data: {
          data: [
            { area_id: zoneId * 10 + 1, area_name: `Area ${zoneId}a` },
            { area_id: zoneId * 10 + 2, area_name: `Area ${zoneId}b` },
          ],
        },
      };
    },
  };
  return transport;
}

test("the city filter skips every city that was not selected", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  const run = await service.startSync({
    provider: provider.id,
    environment: "SANDBOX",
    cityIds: [1],
  });

  assert.equal(run.status, "COMPLETED");
  // 2 zone rows + 2 Dhaka zones × 2 areas.
  assert.equal(state.locations.length, 6);
  assert.deepEqual(
    new Set(state.locations.filter((l: any) => l.level === "ZONE").map((l: any) => l.externalId)),
    new Set(["zone:10", "zone:11"]),
  );
  assert.deepEqual(
    new Set(state.locations.map((l: any) => l.cityExternalId)),
    new Set(["1"]),
  );
  assert.deepEqual(transport.calls.filter((c) => c.startsWith("zones:")), ["zones:1"]);
  assert.ok(!transport.calls.includes("zones:2"));
  assert.ok(!transport.calls.includes("areas:20"));

  // Stored in the existing checkpoint JSON — no schema change.
  assert.deepEqual(state.runs[0].currentCheckpoint?.syncOptions?.cityIds, [1]);
});

test("a resumed filtered run keeps the filter", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  let failZoneEleven = true;
  const transport = makeTransport();
  const getAreas = transport.pathaoGetAreas;
  transport.pathaoGetAreas = async (providerId: string, zoneId: number) => {
    if (zoneId === 11 && failZoneEleven) throw new Error("temporary failure");
    return getAreas(providerId, zoneId);
  };

  const service = buildService(
    db,
    new AdapterRegistry([createPathaoAdapter(transport)]),
    { maxAttemptsPerPage: 1 },
  );

  const failed = await service.startSync({
    provider: provider.id,
    environment: "SANDBOX",
    cityIds: [1],
  });
  assert.equal(failed.status, "FAILED");
  // Both zone rows commit in the ZONES page; zone 10's two areas follow.
  assert.equal(state.locations.length, 4);
  assert.deepEqual(failed.currentCheckpoint?.syncOptions?.cityIds, [1]);

  failZoneEleven = false;
  const resumed = await service.resumeRun(failed.id, "SANDBOX");

  assert.equal(resumed.status, "COMPLETED");
  assert.equal(state.locations.length, 6);
  assert.deepEqual(
    new Set(state.locations.map((l: any) => l.cityExternalId)),
    new Set(["1"]),
  );
  assert.ok(!transport.calls.includes("zones:2"));
  assert.ok(!transport.calls.includes("areas:20"));
});

test("malformed cityIds are rejected before any run row exists", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  const badValues: unknown[] = [["1"], [1.5], [0], [-3], [null], "1"];
  for (const cityIds of badValues) {
    await assert.rejects(
      () =>
        service.startSync({
          provider: provider.id,
          environment: "SANDBOX",
          cityIds: cityIds as any,
        }),
      (err: any) => err?.code === "SYNC_OPTIONS_INVALID",
      `cityIds=${JSON.stringify(cityIds)} should be rejected`,
    );
  }
  assert.equal(state.runs.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("an empty cityIds list is rejected instead of meaning 'full catalogue'", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  await assert.rejects(
    () =>
      service.startSync({
        provider: provider.id,
        environment: "SANDBOX",
        cityIds: [],
      }),
    (err: any) =>
      err?.code === "SYNC_OPTIONS_INVALID" && /empty/.test(err.message),
  );
  assert.equal(state.runs.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("city options come from the synced catalogue without a provider call", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({
    providers: [provider],
    locations: [
      { courierProviderId: provider.id, environment: "SANDBOX", cityExternalId: "2", cityName: "Khulna" },
      { courierProviderId: provider.id, environment: "SANDBOX", cityExternalId: "1", cityName: "Dhaka" },
      { courierProviderId: provider.id, environment: "SANDBOX", cityExternalId: "1", cityName: "Dhaka" },
    ],
  });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  const options = await service.listCityOptions({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(options.source, "SYNCED");
  assert.deepEqual(options.cities, [
    { id: 1, name: "Dhaka" },
    { id: 2, name: "Khulna" },
  ]);
  assert.equal(transport.calls.length, 0);
});

test("with nothing synced the options cost exactly one read-only city request", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  const options = await service.listCityOptions({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(options.source, "PROVIDER");
  assert.deepEqual(options.cities, [
    { id: 1, name: "Dhaka" },
    { id: 2, name: "Khulna" },
  ]);
  assert.deepEqual(transport.calls, ["cities"]);
});

test("a provider without a city concept reports unsupported, not an empty picker claim", async () => {
  const provider = makeProvider({ slug: "redx" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("redx", [{ items: [], nextCheckpoint: null }]);
  const service = buildService(db, new AdapterRegistry([adapter]));

  const options = await service.listCityOptions({
    provider: provider.id,
    environment: "SANDBOX",
  });

  assert.equal(options.source, "UNSUPPORTED");
  assert.deepEqual(options.cities, []);
});

test("cityIds are rejected for a provider that cannot filter by city", async () => {
  const provider = makeProvider({ slug: "redx" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("redx", [{ items: [], nextCheckpoint: null }]);
  const service = buildService(db, new AdapterRegistry([adapter]));

  await assert.rejects(
    () =>
      service.startSync({
        provider: provider.id,
        environment: "SANDBOX",
        cityIds: [1],
      }),
    (err: any) => err?.code === "SYNC_OPTIONS_INVALID",
  );
  assert.equal(state.runs.length, 0);
});

test("the city options endpoint obeys the sandbox host guard", async () => {
  const provider = makeProvider({ sandboxBaseUrl: "https://api-hermes.pathao.com" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const transport = makeTransport();
  const service = buildService(db, new AdapterRegistry([createPathaoAdapter(transport)]));

  await assert.rejects(
    () => service.listCityOptions({ provider: provider.id, environment: "SANDBOX" }),
    (err: any) => err?.code === "SYNC_ENDPOINT_NOT_SANDBOX",
  );
  assert.equal(transport.calls.length, 0);
});
