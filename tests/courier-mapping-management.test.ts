// tests/courier-mapping-management.test.ts
//
// Mapping management surface added on top of the dry-run service:
//   - updateMapping: re-point thana, activate/deactivate, verify/un-verify —
//     audited, environment-checked, never touches provider-side ids
//   - deleteMapping: audit row is written BEFORE the delete and the delete
//     aborts when the audit cannot be persisted (fail-closed)
//   - bulkDeleteMappings: per-id re-validation, shared bulkOperationId,
//     skipped/error accounting, optional $transaction
//   - mappingHistory: append-only audit trail per mapping id
//
// DB-free: Prisma delegates are in-memory stubs. Run with:
//   npx tsx --test tests/courier-mapping-management.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createMappingService, MappingError } from "../src/modules/courier/mapping/mapping.service.ts";

type Row = Record<string, any>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const MASTER_LOCATIONS: Row[] = [
  { id: "dis-dhaka", name: "Dhaka", level: "DISTRICT" },
  { id: "dis-ctg", name: "Chittagong", level: "DISTRICT" },
  { id: "m-gulshan", name: "Gulshan", level: "THANA", parent_id: "dis-dhaka" },
  { id: "m-banani", name: "Banani", level: "THANA", parent_id: "dis-dhaka" },
  { id: "m-agrabad", name: "Agrabad", level: "THANA", parent_id: "dis-ctg" },
];

function baseMapping(overrides: Row = {}): Row {
  return {
    id: "map-1",
    courierProviderId: "P1",
    environment: "SANDBOX",
    locationId: "m-gulshan",
    courierAreaId: "11",
    courierZoneId: "1",
    courierCityId: "1",
    courierAreaName: "Gulshan",
    courierZoneName: "Gulshan",
    courierCityName: "Dhaka",
    isActive: true,
    legacyUnverified: false,
    ...overrides,
  };
}

function createWorld(opts: { mappings?: Row[]; auditLog?: boolean; failAudit?: boolean; transaction?: boolean } = {}) {
  const state = {
    mappings: (opts.mappings ?? [baseMapping()]).map(clone),
    audit: [] as Row[],
    seq: 0,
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
      if (v && typeof v === "object" && !(v instanceof Date) && "contains" in (v as Row)) {
        return String(row[k] ?? "").toLowerCase().includes(String((v as Row).contains).toLowerCase());
      }
      return row[k] === v;
    });

  const auditDelegate = {
    async create(args: Row) {
      if (opts.failAudit) throw new Error("audit store down");
      const row = {
        ...clone(args.data),
        createdAt: new Date(1700000000000 + state.audit.length * 1000).toISOString(),
      };
      state.audit.push(row);
      return clone(row);
    },
    async findMany(args: Row = {}) {
      let rows = state.audit.filter((r) => matchWhere(r, args.where));
      const order = args.orderBy?.createdAt;
      if (order === "desc" || order === "asc") {
        rows = [...rows].sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) * (order === "desc" ? -1 : 1));
      }
      if (args.take) rows = rows.slice(0, args.take);
      return clone(rows);
    },
  };

  const areas = {
    async findFirst(args: Row = {}) {
      return clone(state.mappings.find((r) => matchWhere(r, args.where)) ?? null);
    },
    async update(args: Row) {
      const row = state.mappings.find((r) => matchWhere(r, args.where));
      if (!row) throw new Error("not found");
      Object.assign(row, clone(args.data));
      return clone(row);
    },
    async delete(args: Row) {
      const idx = state.mappings.findIndex((r) => matchWhere(r, args.where));
      if (idx < 0) throw new Error("not found");
      return clone(state.mappings.splice(idx, 1)[0]);
    },
  };

  const db: any = {
    courierServicableAreas: areas,
    locations: {
      async findFirst(args: Row = {}) {
        return clone(MASTER_LOCATIONS.find((r) => matchWhere(r, args.where)) ?? null);
      },
      async findMany() {
        return clone(MASTER_LOCATIONS);
      },
    },
    ...(opts.auditLog === false ? {} : { auditLog: auditDelegate }),
    ...(opts.transaction
      ? { $transaction: (fn: (tx: any) => Promise<any>) => fn(db) }
      : {}),
  };

  return { db, state };
}

const fixedNow = () => new Date("2026-11-20T10:00:00Z");
const ACTOR = { userId: "admin-1", ipAddress: "10.0.0.1", userAgent: "test" };

test("updateMapping re-points the thana, clears legacyUnverified and audits", async () => {
  const { db, state } = createWorld({
    mappings: [baseMapping({ legacyUnverified: true })],
  });
  const service = createMappingService({ db, now: fixedNow });

  const updated = await service.updateMapping({ id: "map-1", locationId: "m-banani", environment: "SANDBOX", actor: ACTOR, reason: "wrong thana" });

  assert.equal(updated.locationId, "m-banani");
  assert.equal(updated.legacyUnverified, false);
  assert.equal(state.mappings[0].courierAreaId, "11", "provider-side ids untouched");

  const audit = state.audit.at(-1)!;
  assert.equal(audit.action, "COURIER_MAPPING_UPDATE");
  assert.equal(audit.entityId, "map-1");
  assert.equal(audit.userId, "admin-1");
  assert.equal(audit.oldData.locationId, "m-gulshan");
  assert.equal(audit.newData.locationId, "m-banani");
  assert.equal(audit.newData.reason, "wrong thana");
});

test("updateMapping toggles isActive and legacyUnverified independently", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  await service.updateMapping({ id: "map-1", isActive: false, environment: "SANDBOX" });
  assert.equal(state.mappings[0].isActive, false);

  await service.updateMapping({ id: "map-1", legacyUnverified: true, environment: "SANDBOX" });
  assert.equal(state.mappings[0].legacyUnverified, true);
  assert.equal(state.mappings[0].locationId, "m-gulshan", "no re-point happened");

  await assert.rejects(
    () => service.updateMapping({ id: "map-1", environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && /Nothing to update/.test(e.message),
  );
});

test("updateMapping enforces THANA target, env match and one-thana-per-provider", async () => {
  const { db, state } = createWorld({
    mappings: [baseMapping(), baseMapping({ id: "map-2", courierAreaId: "22" })],
  });
  const service = createMappingService({ db, now: fixedNow });

  // map-2 already points at m-gulshan; map-1 cannot re-point there.
  await assert.rejects(
    () => service.updateMapping({ id: "map-1", locationId: "m-gulshan", environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && e.code === "LOCATION_ALREADY_MAPPED",
  );

  await assert.rejects(
    () => service.updateMapping({ id: "map-1", locationId: "dis-dhaka", environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && /THANA/.test(e.message),
  );

  await assert.rejects(
    () => service.updateMapping({ id: "map-1", isActive: false, environment: "PRODUCTION" }),
    (e: any) => e.name === "EnvironmentMismatchError" || /environment/i.test(e.message),
  );

  await assert.rejects(
    () => service.updateMapping({ id: "missing", isActive: false, environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && e.statusCode === 404,
  );

  assert.equal(state.mappings.length, 2);
});

test("deleteMapping writes the audit row before deleting", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  const result = await service.deleteMapping({ id: "map-1", environment: "SANDBOX", actor: ACTOR, reason: "cleanup" });

  assert.deepEqual(result, { id: "map-1", deleted: true });
  assert.equal(state.mappings.length, 0);
  const audit = state.audit.at(-1)!;
  assert.equal(audit.action, "COURIER_MAPPING_DELETE");
  assert.equal(audit.entityId, "map-1");
  assert.equal(audit.oldData.courierAreaId, "11");
  assert.equal(audit.newData.reason, "cleanup");
});

test("deleteMapping is fail-closed: no audit store means no delete", async () => {
  const { db, state } = createWorld({ auditLog: false });
  const service = createMappingService({ db, now: fixedNow });

  await assert.rejects(
    () => service.deleteMapping({ id: "map-1", environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && e.code === "AUDIT_UNAVAILABLE",
  );
  assert.equal(state.mappings.length, 1, "mapping survives when audit cannot be written");
});

test("deleteMapping refuses a failing audit write and a wrong environment", async () => {
  const { db, state } = createWorld({ failAudit: true });
  const service = createMappingService({ db, now: fixedNow });

  await assert.rejects(
    () => service.deleteMapping({ id: "map-1", environment: "SANDBOX" }),
    /audit store down/,
  );
  assert.equal(state.mappings.length, 1);

  const { db: db2, state: state2 } = createWorld();
  const service2 = createMappingService({ db: db2, now: fixedNow });
  await assert.rejects(
    () => service2.deleteMapping({ id: "map-1", environment: "PRODUCTION" }),
    (e: any) => e.name === "EnvironmentMismatchError" || /environment/i.test(e.message),
  );
  assert.equal(state2.mappings.length, 1);
});

test("bulkDeleteMappings validates per id, shares one bulkOperationId and audits each row", async () => {
  const { db, state } = createWorld({
    mappings: [
      baseMapping({ id: "map-1" }),
      baseMapping({ id: "map-2", courierAreaId: "22" }),
      baseMapping({ id: "map-prod", environment: "PRODUCTION" }),
    ],
    transaction: true,
  });
  const service = createMappingService({ db, now: fixedNow });

  const result = await service.bulkDeleteMappings({
    ids: ["map-1", "map-2", "map-prod", "missing", "map-1"],
    environment: "SANDBOX",
    actor: ACTOR,
    reason: "stale cleanup",
  });

  assert.equal(result.requested, 4, "duplicate ids are de-duped");
  assert.equal(result.deleted, 2);
  assert.equal(result.skipped, 2, "wrong-env and missing ids are skipped, not deleted");
  assert.equal(result.errors, 0);
  assert.equal(state.mappings.length, 1);
  assert.equal(state.mappings[0].id, "map-prod");

  const bulkAudits = state.audit.filter((a) => a.newData?.bulkOperationId);
  assert.equal(bulkAudits.length, 2);
  assert.equal(bulkAudits[0].newData.bulkOperationId, result.bulkOperationId);
  assert.equal(bulkAudits[1].newData.bulkOperationId, result.bulkOperationId);
  assert.equal(bulkAudits[0].action, "COURIER_MAPPING_DELETE");
});

test("bulkDeleteMappings rejects empty/oversized id lists and missing audit store", async () => {
  const { db } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  await assert.rejects(
    () => service.bulkDeleteMappings({ ids: [], environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError,
  );
  await assert.rejects(
    () => service.bulkDeleteMappings({ ids: Array.from({ length: 501 }, (_, i) => `m${i}`), environment: "SANDBOX" }),
    (e: any) => e instanceof MappingError && /500/.test(e.message),
  );

  const { db: noAudit, state } = createWorld({ auditLog: false });
  const service2 = createMappingService({ db: noAudit, now: fixedNow });
  const result = await service2.bulkDeleteMappings({ ids: ["map-1"], environment: "SANDBOX" });
  assert.equal(result.deleted, 0);
  assert.equal(result.errors, 1);
  assert.equal(state.mappings.length, 1, "audit failure means the row is kept");
});

test("mappingHistory returns the append-only trail for one mapping", async () => {
  const { db, state } = createWorld();
  const service = createMappingService({ db, now: fixedNow });

  await service.updateMapping({ id: "map-1", isActive: false, environment: "SANDBOX", actor: ACTOR });
  await service.deleteMapping({ id: "map-1", environment: "SANDBOX", actor: ACTOR });

  const history = await service.mappingHistory("map-1");
  assert.equal(history.rows.length, 2);
  assert.equal(history.rows[0].action, "COURIER_MAPPING_DELETE");
  assert.equal(history.rows[1].action, "COURIER_MAPPING_UPDATE");

  const other = await service.mappingHistory("map-2");
  assert.equal(other.rows.length, 0);
  assert.equal(state.audit.length, 2, "audit rows are never deleted by the mapping delete");
});
