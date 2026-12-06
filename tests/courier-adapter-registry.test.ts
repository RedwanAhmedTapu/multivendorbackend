// tests/courier-adapter-registry.test.ts
//
// Phase 1 — adapter contract and registry.
//   · capabilities are declared per adapter, not read from DB columns
//   · Steadfast declares NO location sync / NO live quote
//   · Pathao walks city → zone → area and emits one page per zone
//   · RedX chunks its single area list and checkpoints by offset
//   · a brand-new provider can be registered without touching the engine
//
// DB-free and network-free.
//   npx tsx --test tests/courier-adapter-registry.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, createDefaultAdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { createPathaoAdapter } from "../src/modules/courier/providers/pathao.adapter.ts";
import { createRedxAdapter } from "../src/modules/courier/providers/redx.adapter.ts";
import { createSteadfastAdapter } from "../src/modules/courier/providers/steadfast.adapter.ts";
import { CapabilityNotSupportedError } from "../src/modules/courier/providers/adapter.types.ts";

test("default registry exposes pathao, redx and steadfast", () => {
  const registry = createDefaultAdapterRegistry({
    pathao: {} as any,
    redx: {} as any,
  });
  assert.deepEqual(
    registry.list().map((a) => a.slug).sort(),
    ["pathao", "redx", "steadfast"],
  );
  assert.equal(registry.get("PATHao")?.slug, "pathao");
  assert.equal(registry.get("unknown-provider"), null);
  assert.equal(registry.get(null), null);
});

test("capabilities: steadfast has no location sync, no live quote, but has rules and returns", () => {
  const steadfast = createSteadfastAdapter();
  assert.equal(steadfast.capabilities.supportsLocationSync, false);
  assert.equal(steadfast.capabilities.supportsLiveQuote, false);
  assert.equal(steadfast.capabilities.supportsPricingRules, true);
  assert.equal(steadfast.capabilities.supportsBooking, true);
  assert.equal(steadfast.capabilities.supportsReturnShipment, true);
  assert.equal(steadfast.capabilities.supportsCancellation, false);
  assert.equal(steadfast.capabilities.locationSyncStrategy, "NONE");
});

test("steadfast refuses a location fetch with a typed capability error", async () => {
  const steadfast = createSteadfastAdapter();
  await assert.rejects(
    () =>
      steadfast.fetchLocationPage({
        courierProviderId: "p1",
        environment: "SANDBOX",
        checkpoint: null,
      }),
    (err: unknown) =>
      err instanceof CapabilityNotSupportedError &&
      err.slug === "steadfast" &&
      err.capability === "supportsLocationSync",
  );
});

test("pathao walks city → zone → area and preserves names for mapping", async () => {
  const calls: string[] = [];
  const adapter = createPathaoAdapter({
    async pathaoGetCities() {
      calls.push("cities");
      return {
        data: {
          data: [
            { city_id: 1, city_name: "Dhaka" },
            { city_id: 2, city_name: "Chattogram" },
          ],
        },
      };
    },
    async pathaoGetZones(_p, cityId) {
      calls.push(`zones:${cityId}`);
      return {
        data: {
          data:
            cityId === 1
              ? [
                  { zone_id: 10, zone_name: "Gulshan" },
                  { zone_id: 11, zone_name: "Mirpur" },
                ]
              : [],
        },
      };
    },
    async pathaoGetAreas(_p, zoneId) {
      calls.push(`areas:${zoneId}`);
      return {
        data: {
          data:
            zoneId === 10
              ? [{ area_id: 100, area_name: "Gulshan 1", home_delivery_available: true, pickup_available: true }]
              : [{ area_id: 110, area_name: "Mirpur 10" }],
        },
      };
    },
  });

  // Each page performs exactly one provider request, so the walk is drained by
  // following the checkpoint until it reaches null.
  const pages: any[] = [];
  let checkpoint: any = null;
  let guard = 0;
  do {
    const before = calls.length;
    const page = await adapter.fetchLocationPage({
      courierProviderId: "p1",
      environment: "SANDBOX",
      checkpoint,
    });
    assert.ok(calls.length - before <= 1, "a page must never chain provider calls");
    pages.push(page);
    checkpoint = page.nextCheckpoint;
    guard += 1;
  } while (checkpoint && guard < 20);

  const itemPages = pages.filter((p) => p.items.length > 0);
  // Zone page + one area page per zone.
  assert.equal(itemPages.length, 3);

  // The ZONES page emits the mapping units: one row per zone.
  assert.deepEqual(
    itemPages[0].items.map((i: any) => [i.externalId, i.level]),
    [
      ["zone:10", "ZONE"],
      ["zone:11", "ZONE"],
    ],
  );
  const zone = itemPages[0].items[0];
  assert.equal(zone.cityName, "Dhaka");
  assert.equal(zone.zoneName, "Gulshan");
  assert.equal(zone.externalParentId, "1");

  // Areas are booking ids only.
  const item = itemPages[1].items[0];
  assert.equal(item.externalId, "100");
  assert.equal(item.level, "AREA");
  assert.equal(item.cityName, "Dhaka");
  assert.equal(item.zoneName, "Gulshan");
  assert.equal(item.cityExternalId, "1");
  assert.equal(item.zoneExternalId, "10");
  assert.equal(item.pickupAvailable, true);
  assert.equal(itemPages[2].items[0].externalId, "110");
  assert.equal(itemPages[2].items[0].level, "AREA");
  assert.equal(itemPages[2].items[0].zoneName, "Mirpur");
  assert.equal(pages.at(-1).nextCheckpoint, null);

  // Zone list was requested once per city, not per area.
  assert.deepEqual(calls.filter((c) => c.startsWith("zones:")), ["zones:1", "zones:2"]);
});

test("redx chunks the flat area list into offset pages", async () => {
  const areas = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1,
    name: `Area ${i + 1}`,
    district_name: "Dhaka",
    post_code: 1200 + i,
  }));
  const adapter = createRedxAdapter({
    async redxGetAreas() {
      return { areas };
    },
  });

  const p1 = await adapter.fetchLocationPage({
    courierProviderId: "p1",
    environment: "SANDBOX",
    checkpoint: null,
  });
  assert.equal(p1.items.length, 100);
  assert.deepEqual(p1.nextCheckpoint, { offset: 100 });
  assert.equal(p1.items[0].externalId, "1");
  assert.equal(p1.items[0].cityName, "Dhaka");

  const p2 = await adapter.fetchLocationPage({
    courierProviderId: "p1",
    environment: "SANDBOX",
    checkpoint: p1.nextCheckpoint,
  });
  assert.equal(p2.items.length, 100);
  assert.equal(p2.items[0].externalId, "101");

  const p3 = await adapter.fetchLocationPage({
    courierProviderId: "p1",
    environment: "SANDBOX",
    checkpoint: p2.nextCheckpoint,
  });
  assert.equal(p3.items.length, 50);
  assert.equal(p3.nextCheckpoint, null);
});

test("a future provider is added by one adapter and one registration", async () => {
  const registry = new AdapterRegistry([createSteadfastAdapter()]);
  registry.register({
    slug: "futurecourier",
    displayName: "Future Courier",
    capabilities: {
      supportsLocationSync: true,
      supportsStoreSync: false,
      supportsLiveQuote: false,
      supportsPricingRules: true,
      supportsBooking: false,
      supportsTracking: false,
      supportsWebhook: false,
      supportsCancellation: false,
      supportsReturnShipment: false,
      locationSyncStrategy: "FULL_ONLY",
      locationPagination: "CURSOR",
      locationIdentity: "COMPOSITE_NAME_HIERARCHY",
    },
    async fetchLocationPage() {
      return { items: [], nextCheckpoint: null };
    },
  });

  const matrix = registry.capabilityMatrix();
  assert.equal(matrix.length, 2);
  assert.equal(registry.get("futurecourier")?.capabilities.locationPagination, "CURSOR");
  assert.equal(registry.get("futurecourier")?.capabilities.locationIdentity, "COMPOSITE_NAME_HIERARCHY");
});
