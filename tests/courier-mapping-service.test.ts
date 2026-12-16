// tests/courier-mapping-service.test.ts
//
// Dry-run-first mapping service:
//   - preview() writes nothing
//   - apply() creates only AUTO rows (legacyUnverified=false), never updates or
//     deletes, and is idempotent on a second run
//   - alias / parent-mismatch / already-mapped rows are review-only
//   - existing mappings are left untouched
//   - environment-scoped and paginated listing
//
// DB-free: Prisma delegates are in-memory stubs. Run with:
//   npx tsx --test tests/courier-mapping-service.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createMappingService, MappingError } from "../src/modules/courier/mapping/mapping.service.ts";

type Row = Record<string, any>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const MASTER_LOCATIONS: Row[] = [
  { id: "dis-dhaka", name: "Dhaka", level: "DISTRICT" },
  { id: "dis-kushtia", name: "Kushtia", level: "DISTRICT" },
  { id: "dis-ctg", name: "Chattogram", level: "DISTRICT" },
  { id: "m-gulshan", external_code: "SEED-BD-DMP-DHK-04-GULSHAN", name: "Gulshan", level: "THANA", parent_id: "dis-dhaka" },
  { id: "m-banani", external_code: "SEED-BD-DMP-DHK-20-BANANI", name: "Banani", level: "THANA", parent_id: "dis-dhaka" },
  { id: "m-mir-kushtia", external_code: "SEED-BD-UPZ-KUSHTIA-MIRPUR", name: "Mirpur", level: "THANA", parent_id: "dis-kushtia" },
  { id: "m-ctg", external_code: "SEED-BD-DMP-CTG-CHATTOGRAM", name: "Chattogram", level: "THANA", parent_id: "dis-ctg" },
];

const gulshanZones = [
  { externalId: "zone:1", level: "ZONE", name: "Gulshan", zoneExternalId: "1", zoneName: "Gulshan", cityExternalId: "1", cityName: "Dhaka", isPresent: true, environment: "SANDBOX" },
];

const gulshanAreas = [
  { externalId: "12", level: "AREA", name: "Gulshan 1", zoneExternalId: "1", zoneName: "Gulshan", areaName: "Gulshan 1", cityExternalId: "1", cityName: "Dhaka", areaExternalId: "12", homeDeliveryAvailable: true, pickupAvailable: false, isPresent: true, environment: "SANDBOX" },
  { externalId: "11", level: "AREA", name: "Gulshan", zoneExternalId: "1", zoneName: "Gulshan", areaName: "Gulshan", cityExternalId: "1", cityName: "Dhaka", areaExternalId: "11", homeDeliveryAvailable: true, pickupAvailable: true, isPresent: true, environment: "SANDBOX" },
];

const otherZones = [
  { externalId: "zone:2", level: "ZONE", name: "Mirpur", zoneExternalId: "2", zoneName: "Mirpur", cityExternalId: "1", cityName: "Dhaka", isPresent: true, environment: "SANDBOX" },
  { externalId: "zone:3", level: "ZONE", name: "Chittagong", zoneExternalId: "3", zoneName: "Chittagong", cityExternalId: "2", cityName: "Chittagong", isPresent: true, environment: "SANDBOX" },
  { externalId: "zone:4", level: "ZONE", name: "Atlantis", zoneExternalId: "4", zoneName: "Atlantis", cityExternalId: "3", cityName: "Nowhere", isPresent: true, environment: "SANDBOX" },
];

const otherAreas = [
  { externalId: "21", level: "AREA", name: "Mirpur", zoneExternalId: "2", zoneName: "Mirpur", areaName: "Mirpur", cityExternalId: "1", cityName: "Dhaka", homeDeliveryAvailable: true, pickupAvailable: true, isPresent: true, environment: "SANDBOX" },
  { externalId: "31", level: "AREA", name: "Chittagong", zoneExternalId: "3", zoneName: "Chittagong", areaName: "Chittagong", cityExternalId: "2", cityName: "Chittagong", homeDeliveryAvailable: true, pickupAvailable: false, isPresent: true, environment: "SANDBOX" },
  { externalId: "41", level: "AREA", name: "Atlantis", zoneExternalId: "4", zoneName: "Atlantis", areaName: "Atlantis", cityExternalId: "3", cityName: "Nowhere", homeDeliveryAvailable: true, pickupAvailable: false, isPresent: true, environment: "SANDBOX" },
];

function createWorld(opts: {
  providerLocations?: Row[];
  mappings?: Row[];
  failCreatesWithP2002?: boolean;
} = {}) {
  const state = {
    providerLocations: (opts.providerLocations ?? [
      ...gulshanZones,
      ...gulshanAreas,
      ...otherZones,
      ...otherAreas,
    ]).map((r) => ({ courierProviderId: "P1", ...r })),
    mappings: (opts.mappings ?? []).map(clone),
    creates: [] as Row[],
    updates: [] as Row[],
    failCreatesWithP2002: opts.failCreatesWithP2002 ?? false,
  };

  const matchWhere = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (v && typeof v === "object" && !(v instanceof Date) && "not" in (v as Row)) {
        return row[k] !== (v as Row).not;
      }
      if (v && typeof v === "object" && Array.isArray((v as Row).in)) {
        return (v as { in: unknown[] }).in.includes(row[k]);
      }
      return row[k] === v;
    });

  let seq = 0;
  const db: any = {
    courierProviderLocation: {
      async findMany(args: Row = {}) {
        const rows = state.providerLocations.filter((r) => matchWhere(r, args.where));
        if (args.orderBy?.externalId === "asc") rows.sort((a, b) => String(a.externalId).localeCompare(String(b.externalId)));
        return clone(rows);
      },
    },
    courierServicableAreas: {
      async findMany(args: Row = {}) {
        return clone(state.mappings.filter((r) => matchWhere(r, args.where)));
      },
      async count(args: Row = {}) {
        return state.mappings.filter((r) => matchWhere(r, args.where)).length;
      },
      async findFirst(args: Row = {}) {
        return clone(state.mappings.find((r) => matchWhere(r, args.where)) ?? null);
      },
      async create(args: Row) {
        const d = args.data;
        if (
          state.failCreatesWithP2002 ||
          state.mappings.some(
            (m) =>
              m.courierProviderId === d.courierProviderId &&
              String(m.courierAreaId) === String(d.courierAreaId) &&
              m.environment === d.environment,
          )
        ) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const row = { id: `map-${++seq}`, ...clone(d) };
        state.mappings.push(row);
        state.creates.push(clone(row));
        return clone(row);
      },
      async update(args: Row) {
        const row = state.mappings.find((m) => matchWhere(m, args.where));
        if (!row) throw new Error("not found");
        Object.assign(row, clone(args.data));
        state.updates.push({ where: clone(args.where), data: clone(args.data) });
        return clone(row);
      },
    },
    locations: {
      async findMany(args: Row = {}) {
        const { name: nameFilter, ...where } = args.where ?? {};
        let rows = MASTER_LOCATIONS.filter((r) => matchWhere(r, where));
        if (nameFilter?.contains) {
          const needle = String(nameFilter.contains).toLowerCase();
          rows = rows.filter((r) => r.name.toLowerCase().includes(needle));
        }
        if (args.orderBy?.name === "asc") rows = [...rows].sort((a, b) => a.name.localeCompare(b.name));
        return clone(rows);
      },
      async findFirst(args: Row = {}) {
        return clone(MASTER_LOCATIONS.find((r) => matchWhere(r, args.where)) ?? null);
      },
    },
  };

  return { db, state };
}

const fixedNow = () => new Date("2026-11-20T10:00:00Z");

test("preview writes nothing and reports AUTO only for exact name + parent", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  const result = await service.preview({ providerId: "P1", environment: "SANDBOX" });

  assert.equal(state.creates.length, 0);
  assert.equal(state.updates.length, 0);
  assert.equal(result.environment, "SANDBOX");
  assert.deepEqual(
    { ...result.stats },
    { total: 4, auto: 1, needsReview: 2, unmatched: 1, alreadyMapped: 0, masterThanas: 4 },
  );

  const gulshan = result.rows.find((r) => r.unit.name === "Gulshan")!;
  assert.equal(gulshan.decision.status, "AUTO");
  assert.equal(gulshan.decision.masterLocationId, "m-gulshan");
  assert.equal(gulshan.unit.areaId, "11", "representative area is the one named after the zone");
  assert.equal(gulshan.unit.representative, true);

  const mirpur = result.rows.find((r) => r.unit.name === "Mirpur")!;
  assert.equal(mirpur.decision.status, "NEEDS_REVIEW");
  assert.equal(mirpur.decision.masterLocationId, null);

  const ctg = result.rows.find((r) => r.unit.name === "Chittagong")!;
  assert.equal(ctg.decision.status, "NEEDS_REVIEW");
  assert.equal(ctg.decision.method, "ALIAS");

  const atlantis = result.rows.find((r) => r.unit.name === "Atlantis")!;
  assert.equal(atlantis.decision.status, "UNMATCHED");
});

test("apply creates only AUTO mappings, verified, with the representative area id", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  const result = await service.apply({ providerId: "P1", environment: "SANDBOX" });

  assert.equal(result.created, 1);
  assert.equal(result.skipped, 0);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.updates.length, 0, "apply never updates existing rows");

  const row = state.mappings[0];
  assert.equal(row.courierProviderId, "P1");
  assert.equal(row.environment, "SANDBOX");
  assert.equal(row.locationId, "m-gulshan");
  assert.equal(row.courierAreaId, "11");
  assert.equal(row.courierZoneId, "1");
  assert.equal(row.courierAreaName, "Gulshan");
  assert.equal(row.legacyUnverified, false);
  assert.equal(row.isActive, true);
  assert.equal(row.rawData.mappingSource, "auto-matcher");
  assert.equal(row.rawData.zoneGrouped, true);
  assert.equal(row.rawData.memberCount, 2);
});

test("a second apply is a no-op and the first apply left review rows alone", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  await service.apply({ providerId: "P1", environment: "SANDBOX" });
  const second = await service.apply({ providerId: "P1", environment: "SANDBOX" });

  assert.equal(second.created, 0);
  assert.equal(second.preview.alreadyMapped, 1);
  assert.equal(second.preview.needsReview, 2);
  assert.equal(state.mappings.length, 1, "alias/ambiguous/unmatched rows are never auto-saved");
  assert.equal(state.updates.length, 0);
});

test("an existing mapping is reported ALREADY_MAPPED and left untouched", async () => {
  const { db, state } = createWorld({
    mappings: [
      {
        id: "map-old",
        courierProviderId: "P1",
        environment: "SANDBOX",
        locationId: "m-banani",
        courierAreaId: "11",
        courierZoneId: "1",
        courierAreaName: "Gulshan",
        legacyUnverified: true,
      },
    ],
  });
  const service = createMappingService({ db, now: fixedNow });

  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  const gulshan = preview.rows.find((r) => r.unit.name === "Gulshan")!;
  assert.equal(gulshan.decision.status, "ALREADY_MAPPED");
  assert.equal(gulshan.existingMappingId, "map-old");

  const applied = await service.apply({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(applied.created, 0);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].locationId, "m-banani", "existing mapping is never overwritten");
  assert.equal(state.mappings[0].legacyUnverified, true);
});

test("AUTO is downgraded when the master thana is already mapped to another provider area", async () => {
  const { db, state } = createWorld({
    providerLocations: [gulshanZones[0], gulshanAreas[1]],
    mappings: [
      {
        id: "map-other",
        courierProviderId: "P1",
        environment: "SANDBOX",
        locationId: "m-gulshan",
        courierAreaId: "999",
        legacyUnverified: false,
      },
    ],
  });
  const service = createMappingService({ db, now: fixedNow });

  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(preview.rows[0].decision.status, "NEEDS_REVIEW");
  assert.match(preview.rows[0].decision.reason, /already mapped/);

  const applied = await service.apply({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(applied.created, 0);
  assert.equal(state.mappings.length, 1);
});

test("only ZONE, THANA and AREA rows reach the matcher", async () => {
  const { db } = createWorld({
    providerLocations: [
      gulshanZones[0],
      gulshanAreas[1],
      { externalId: "div:1", level: "DIVISION", name: "Dhaka", environment: "SANDBOX" },
      { externalId: "dis:1", level: "DISTRICT", name: "Dhaka", environment: "SANDBOX" },
    ],
  });
  const service = createMappingService({ db, now: fixedNow });

  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(preview.stats.total, 1, "the Gulshan zone is the only unit");
  assert.equal(preview.rows[0].unit.name, "Gulshan");
});

test("a reviewed mapping for a zone with no bookable area is refused", async () => {
  const { db, state } = createWorld({ providerLocations: [otherZones[0]] });
  const service = createMappingService({ db, now: fixedNow });

  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(preview.rows[0].decision.status, "NEEDS_REVIEW");
  assert.equal(preview.rows[0].unit.areaId, "");

  await assert.rejects(
    () =>
      service.createManual({
        providerId: "P1",
        environment: "SANDBOX",
        unitKey: preview.rows[0].unit.key,
        locationId: "m-mir-kushtia",
      }),
    (error: any) => error instanceof MappingError && error.code === "UNIT_NOT_BOOKABLE",
  );
  assert.equal(state.creates.length, 0);
});

test("a concurrent unique-constraint conflict is skipped, not fatal", async () => {
  const { db } = createWorld({ failCreatesWithP2002: true });
  const service = createMappingService({ db, now: fixedNow });

  const result = await service.apply({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(result.created, 0);
  assert.equal(result.skipped, 1);
});

test("environments are mapped independently", async () => {
  const prodZone = {
    ...gulshanZones[0],
    externalId: "zone:5",
    zoneExternalId: "5",
    environment: "PRODUCTION",
  };
  const prodRow = {
    ...gulshanAreas[1],
    externalId: "51",
    zoneExternalId: "5",
    areaExternalId: "51",
    environment: "PRODUCTION",
  };
  const { db, state } = createWorld({ providerLocations: [...gulshanZones, ...gulshanAreas, prodZone, prodRow] });
  const service = createMappingService({ db, now: fixedNow });

  const sandbox = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  const production = await service.preview({ providerId: "P1", environment: "PRODUCTION" });
  assert.equal(sandbox.rows.length, 1);
  assert.equal(production.rows.length, 1);
  assert.equal(production.rows[0].unit.zoneExternalId, "5");

  await service.apply({ providerId: "P1", environment: "PRODUCTION" });
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].environment, "PRODUCTION");
  assert.equal(state.mappings[0].courierAreaId, "51");
});

test("list resolves master names and filters by normalized query", async () => {
  const { db } = createWorld();
  const service = createMappingService({ db, now: fixedNow });
  await service.apply({ providerId: "P1", environment: "SANDBOX" });

  const all = await service.list({ providerId: "P1", environment: "SANDBOX" });
  assert.equal(all.total, 1);
  assert.equal(all.rows[0].locationName, "Gulshan");
  assert.equal(all.rows[0].districtName, "Dhaka");

  const hit = await service.list({ providerId: "P1", environment: "SANDBOX", q: "gulsh" });
  assert.equal(hit.rows.length, 1);
  const miss = await service.list({ providerId: "P1", environment: "SANDBOX", q: "kushtia" });
  assert.equal(miss.rows.length, 0);
});

test("updateLocation requires a THANA target and clears legacyUnverified", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });
  await service.apply({ providerId: "P1", environment: "SANDBOX" });
  const id = state.mappings[0].id;

  const updated = await service.updateLocation({ id, locationId: "m-banani", environment: "SANDBOX" });
  assert.equal(updated.locationId, "m-banani");
  assert.equal(updated.legacyUnverified, false);

  await assert.rejects(
    () => service.updateLocation({ id, locationId: "dis-dhaka", environment: "SANDBOX" }),
    (error: any) => error instanceof MappingError && /THANA/.test(error.message),
  );
  await assert.rejects(
    () => service.updateLocation({ id: "missing", locationId: "m-banani", environment: "SANDBOX" }),
    (error: any) => error instanceof MappingError && error.statusCode === 404,
  );
});

test("updateLocation cannot point two units at the same master thana", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });
  await service.apply({ providerId: "P1", environment: "SANDBOX" });
  const mirpurCreated = await service.createManual({
    providerId: "P1",
    environment: "SANDBOX",
    unitKey: "zone:2",
    locationId: "m-mir-kushtia",
  });

  await assert.rejects(
    () => service.updateLocation({ id: mirpurCreated.id, locationId: "m-gulshan", environment: "SANDBOX" }),
    (error: any) => error instanceof MappingError && error.code === "LOCATION_ALREADY_MAPPED",
  );
  assert.equal(state.updates.length, 0);
});

test("a reviewed (manual) mapping saves a NEEDS_REVIEW unit with source manual-review", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });
  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  const mirpur = preview.rows.find((r) => r.unit.name === "Mirpur")!;

  const created = await service.createManual({
    providerId: "P1",
    environment: "SANDBOX",
    unitKey: mirpur.unit.key,
    locationId: "m-mir-kushtia",
  });

  assert.equal(created.locationId, "m-mir-kushtia");
  assert.equal(created.legacyUnverified, false);
  assert.equal(created.rawData.mappingSource, "manual-review");
  assert.equal(created.rawData.reviewedDecision, "NEEDS_REVIEW");
  assert.equal(state.creates.length, 1);

  // The same unit is now ALREADY_MAPPED and a second manual save is refused.
  await assert.rejects(
    () => service.createManual({ providerId: "P1", environment: "SANDBOX", unitKey: mirpur.unit.key, locationId: "m-mir-kushtia" }),
    (error: any) => error instanceof MappingError && error.code === "ALREADY_MAPPED",
  );
});

test("reviewed mapping refuses AUTO units, unknown units and taken master locations", async () => {
  const { db } = createWorld();
  const service = createMappingService({ db, now: fixedNow });
  const preview = await service.preview({ providerId: "P1", environment: "SANDBOX" });
  const gulshan = preview.rows.find((r) => r.unit.name === "Gulshan")!;
  const mirpur = preview.rows.find((r) => r.unit.name === "Mirpur")!;

  await assert.rejects(
    () => service.createManual({ providerId: "P1", environment: "SANDBOX", unitKey: gulshan.unit.key, locationId: "m-gulshan" }),
    (error: any) => error instanceof MappingError && error.code === "AUTO_MATCH_REQUIRES_APPLY",
  );

  await assert.rejects(
    () => service.createManual({ providerId: "P1", environment: "SANDBOX", unitKey: "zone:nope", locationId: "m-banani" }),
    (error: any) => error instanceof MappingError && error.code === "UNIT_NOT_FOUND",
  );

  await assert.rejects(
    () => service.createManual({ providerId: "P1", environment: "SANDBOX", unitKey: mirpur.unit.key, locationId: "dis-dhaka" }),
    (error: any) => error instanceof MappingError && /THANA/.test(error.message),
  );

  // m-gulshan is already used by the AUTO unit, so it cannot be reused.
  await service.apply({ providerId: "P1", environment: "SANDBOX" });
  await assert.rejects(
    () => service.createManual({ providerId: "P1", environment: "SANDBOX", unitKey: mirpur.unit.key, locationId: "m-gulshan" }),
    (error: any) => error instanceof MappingError && error.code === "LOCATION_ALREADY_MAPPED",
  );
});

test("masterLocations searches thanas and reports their district", async () => {
  const { db } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  const rows = await service.masterLocations({ q: "gul" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "m-gulshan");
  assert.equal(rows[0].districtName, "Dhaka");

  const all = await service.masterLocations();
  assert.equal(all.length, 4);
  assert.ok(all.every((r) => r.districtName));
});
