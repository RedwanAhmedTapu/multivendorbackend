// src/modules/courier/mapping/mapping.service.ts
//
// Dry-run-first mapping between synced provider locations and FinixMart master
// locations.
//
// Guarantees:
//   · preview() writes nothing. apply() only INSERTS mappings whose decision is
//     AUTO (exact name + matching parent district). It never updates or deletes
//     an existing mapping, and a second apply inserts nothing.
//   · NEEDS_REVIEW / UNMATCHED rows are returned for the admin review UI and are
//     never auto-saved. Aliases are review-only by design.
//   · Environment-scoped: sandbox and production catalogues map independently.
//   · Pathao zones are one unit with a deterministic representative area
//     (area whose name equals the zone name first, else lowest area id).

import { prisma } from "../../../config/prisma.ts";
import {
  EnvironmentMismatchError,
  requireEnvironment,
} from "../environment.ts";
import {
  buildProviderUnits,
  decideMatch,
  normalizeName,
  summaryOf,
  type MasterThana,
  type MatchDecision,
  type ProviderUnit,
  type ProviderUnitSource,
} from "./matcher.ts";

export type ProviderEnvironment = "SANDBOX" | "PRODUCTION";

export class MappingError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(message: string, statusCode = 400, code = "MAPPING_ERROR") {
    super(message);
    this.name = "MappingError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface MappingDb {
  courierProviderLocation: { findMany(args?: any): Promise<any[]> };
  courierServicableAreas: {
    findMany(args?: any): Promise<any[]>;
    findFirst(args?: any): Promise<any | null>;
    findUnique(args?: any): Promise<any | null>;
    create(args: any): Promise<any>;
    update(args: any): Promise<any>;
    delete(args: any): Promise<any>;
    count(args?: any): Promise<number>;
  };
  locations: {
    findMany(args?: any): Promise<any[]>;
    findFirst(args?: any): Promise<any | null>;
  };
  /** Provider catalogue (slug/name) for directory column headers. Optional so
   *  older test doubles keep working; the directory falls back to ids seen in
   *  mappings/catalogue rows. */
  courierProviders?: {
    findMany(args?: any): Promise<any[]>;
  };
  /** Append-only audit trail (audit_logs). Optional so older test doubles keep
   *  working; destructive operations REQUIRE it and fail closed without it. */
  auditLog?: {
    create(args: any): Promise<any>;
    findMany(args?: any): Promise<any[]>;
  };
  /** Optional transaction runner; bulk delete falls back to sequential writes
   *  when the injected db cannot transact. */
  $transaction?: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
}

/** Who performed a mapping change — captured into audit_logs. */
export interface MappingActor {
  userId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface MappingChangeInput {
  id: string;
  environment: ProviderEnvironment | string;
  locationId?: string;
  /** Activate/deactivate the mapping row (isActive). */
  isActive?: boolean;
  /** Verify (false) or un-verify (true) a legacy mapping. */
  legacyUnverified?: boolean;
  reason?: string;
  actor?: MappingActor;
}

export interface MappingPreviewRow {
  unit: ProviderUnit;
  decision: MatchDecision;
  existingMappingId: string | null;
}

export interface MappingPreview {
  providerId: string;
  environment: ProviderEnvironment;
  stats: ReturnType<typeof summaryOf> & { masterThanas: number };
  rows: MappingPreviewRow[];
}

/** The UI-supplied environment is mandatory; there is no default. */
const envOf = (value: unknown): ProviderEnvironment => requireEnvironment(value);

async function loadMasterThanas(db: MappingDb): Promise<MasterThana[]> {
  const [thanas, districts] = await Promise.all([
    db.locations.findMany({
      where: { level: "THANA" },
      select: { id: true, name: true, parent_id: true, external_code: true },
    }),
    db.locations.findMany({
      where: { level: "DISTRICT" },
      select: { id: true, name: true },
    }),
  ]);
  const districtName = new Map<string, string>(
    districts.map((d: any) => [d.id, String(d.name ?? "")]),
  );
  return thanas
    .filter((t: any) => t.parent_id && districtName.has(t.parent_id))
    .map((t: any) => ({
      id: t.id,
      name: String(t.name ?? ""),
      parentDistrictId: t.parent_id,
      parentDistrictName: districtName.get(t.parent_id) ?? "",
      externalCode: t.external_code ?? null,
    }));
}

export function createMappingService(deps: { db: any; now?: () => Date }) {
  const db = deps.db as MappingDb;
  const now = deps.now ?? (() => new Date());

  const ENTITY = "CourierServicableAreas";

  /** Best-effort audit write for non-destructive changes. */
  async function auditSoft(
    action: string,
    entityId: string,
    oldData: unknown,
    newData: unknown,
    actor?: MappingActor,
    extra?: Record<string, unknown>,
  ) {
    if (!db.auditLog) return;
    try {
      await db.auditLog.create({
        data: {
          userId: actor?.userId ?? null,
          action,
          entity: ENTITY,
          entityId,
          oldData: oldData ?? undefined,
          newData: { ...(newData && typeof newData === "object" ? newData : { value: newData }), ...(extra ?? {}) },
          ipAddress: actor?.ipAddress ?? null,
          userAgent: actor?.userAgent ?? null,
        },
      });
    } catch (err) {
      console.warn(`[courier-mapping] audit write failed (${action} ${entityId}):`, (err as Error)?.message ?? err);
    }
  }

  /** Fail-closed audit write: destructive operations abort when it cannot be
   *  persisted, so a mapping is never deleted without a trace. */
  async function auditRequired(
    action: string,
    entityId: string,
    oldData: unknown,
    newData: unknown,
    actor?: MappingActor,
    extra?: Record<string, unknown>,
  ) {
    if (!db.auditLog) {
      throw new MappingError("Audit log is unavailable — refusing to change mappings", 500, "AUDIT_UNAVAILABLE");
    }
    await db.auditLog.create({
      data: {
        userId: actor?.userId ?? null,
        action,
        entity: ENTITY,
        entityId,
        oldData: oldData ?? undefined,
        newData: { ...(newData && typeof newData === "object" ? newData : { value: newData }), ...(extra ?? {}) },
        ipAddress: actor?.ipAddress ?? null,
        userAgent: actor?.userAgent ?? null,
      },
    });
  }

  async function preview(input: {
    providerId: string;
    environment: ProviderEnvironment | string;
  }): Promise<MappingPreview> {
    if (!input.providerId) throw new MappingError("providerId is required");
    const environment = envOf(input.environment);

    const [rows, master, existing] = await Promise.all([
      // ZONE rows are the Pathao mapping units; AREA rows are fetched only so
      // the unit builder can choose the representative booking id; THANA rows
      // are the RedX units. Other levels never participate.
      db.courierProviderLocation.findMany({
        where: {
          courierProviderId: input.providerId,
          environment,
          isPresent: true,
          level: { in: ["ZONE", "THANA", "AREA"] },
        },
        orderBy: { externalId: "asc" },
      }),
      loadMasterThanas(db),
      db.courierServicableAreas.findMany({
        where: { courierProviderId: input.providerId, environment },
        select: {
          id: true,
          locationId: true,
          courierAreaId: true,
          courierZoneId: true,
          courierAreaName: true,
        },
      }),
    ]);

    const units = buildProviderUnits(rows as ProviderUnitSource[]);
    const mappedAreaIds = new Set<string>(existing.map((m: any) => String(m.courierAreaId)));
    const mappedZoneIds = new Set<string>(
      existing.filter((m: any) => m.courierZoneId).map((m: any) => String(m.courierZoneId)),
    );
    const mappedLocations = new Map<string, any>(
      existing.map((m: any) => [String(m.locationId), m]),
    );

    const out: MappingPreviewRow[] = units.map((unit) => {
      if (
        mappedAreaIds.has(unit.areaId) ||
        (unit.zoneExternalId && mappedZoneIds.has(unit.zoneExternalId))
      ) {
        const hit =
          existing.find((m: any) => String(m.courierAreaId) === unit.areaId) ??
          existing.find((m: any) => String(m.courierZoneId ?? "") === unit.zoneExternalId);
        return {
          unit,
          existingMappingId: hit ? String(hit.id) : null,
          decision: {
            status: "ALREADY_MAPPED",
            method: "NONE",
            reason: "A mapping already exists for this provider unit",
            masterLocationId: hit ? String(hit.locationId) : null,
            candidates: [],
          },
        };
      }

      const decision = decideMatch(unit, master);
      if (decision.status === "AUTO" && decision.masterLocationId && mappedLocations.has(decision.masterLocationId)) {
        return {
          unit,
          existingMappingId: null,
          decision: {
            ...decision,
            status: "NEEDS_REVIEW",
            reason: "That master location is already mapped to another provider area",
          },
        };
      }
      return { unit, existingMappingId: null, decision };
    });

    return {
      providerId: input.providerId,
      environment,
      stats: { ...summaryOf(out), masterThanas: master.length },
      rows: out,
    };
  }

  async function apply(input: {
    providerId: string;
    environment: ProviderEnvironment | string;
    actor?: MappingActor;
    reason?: string;
  }): Promise<{
    providerId: string;
    environment: ProviderEnvironment;
    preview: MappingPreview["stats"];
    created: number;
    skipped: number;
    createdRows: Array<{ id: string; locationId: string; unitKey: string }>;
  }> {
    const result = await preview(input);
    const createdRows: Array<{ id: string; locationId: string; unitKey: string }> = [];
    let skipped = 0;

    for (const row of result.rows) {
      if (row.decision.status !== "AUTO" || !row.decision.masterLocationId) continue;
      const { unit } = row;
      try {
        const created = await db.courierServicableAreas.create({
          data: {
            courierProviderId: result.providerId,
            environment: result.environment,
            locationId: row.decision.masterLocationId,
            courierCityId: unit.cityExternalId,
            courierZoneId: unit.zoneExternalId,
            courierAreaId: unit.areaId,
            courierCityName: unit.cityName,
            courierZoneName: unit.zoneName,
            courierAreaName: unit.name,
            homeDeliveryAvailable: unit.homeDeliveryAvailable,
            pickupAvailable: unit.pickupAvailable,
            legacyUnverified: false,
            isActive: true,
            lastSyncedAt: now(),
            rawData: {
              mappingSource: "auto-matcher",
              exactName: unit.name,
              representativeAreaId: unit.areaId,
              representativeAreaName: unit.areaName,
              zoneGrouped: Boolean(unit.zoneExternalId),
              memberCount: unit.memberCount,
            },
          },
        });
        createdRows.push({
          id: String(created.id),
          locationId: row.decision.masterLocationId,
          unitKey: unit.key,
        });
      } catch (error: any) {
        // P2002 = unique (provider, area, environment) already exists. A second
        // apply is a no-op by design; anything else is a real failure.
        if (error?.code === "P2002") {
          skipped += 1;
          continue;
        }
        throw error;
      }
    }

    // One audit row per apply run — the created mapping ids are the payload.
    // Best-effort: the mappings are already committed; a missing audit row is
    // logged, never allowed to fail the apply.
    await auditSoft(
      "COURIER_MAPPING_APPLY",
      `${result.providerId}:${result.environment}`,
      null,
      {
        providerId: result.providerId,
        environment: result.environment,
        createdIds: createdRows.map((r) => r.id),
        createdCount: createdRows.length,
        skipped,
        unitKeys: createdRows.map((r) => r.unitKey),
        reason: input.reason ?? null,
      },
      input.actor,
      { bulkOperationId: `apply-${now().toISOString()}` },
    );

    return {
      providerId: result.providerId,
      environment: result.environment,
      preview: result.stats,
      created: createdRows.length,
      skipped,
      createdRows,
    };
  }

  async function list(input: {
    providerId: string;
    environment: ProviderEnvironment | string;
    take?: number;
    skip?: number;
    q?: string;
    isActive?: boolean;
    legacyUnverified?: boolean;
  }) {
    if (!input.providerId) throw new MappingError("providerId is required");
    const environment = envOf(input.environment);
    const take = Math.min(Math.max(input.take ?? 100, 1), 200);
    const skip = Math.max(input.skip ?? 0, 0);

    const where: Record<string, any> = { courierProviderId: input.providerId, environment };
    if (input.isActive !== undefined) where.isActive = input.isActive;
    if (input.legacyUnverified !== undefined) where.legacyUnverified = input.legacyUnverified;

    const [rows, total, thanas, districts] = await Promise.all([
      db.courierServicableAreas.findMany({
        where,
        orderBy: [{ legacyUnverified: "asc" }, { lastSyncedAt: "desc" }],
        take,
        skip,
      }),
      db.courierServicableAreas.count({ where }),
      db.locations.findMany({ where: { level: "THANA" }, select: { id: true, name: true, parent_id: true } }),
      db.locations.findMany({ where: { level: "DISTRICT" }, select: { id: true, name: true } }),
    ]);

    const thanaById = new Map<string, any>(thanas.map((t: any) => [t.id, t]));
    const districtById = new Map<string, string>(
      districts.map((d: any) => [d.id, String(d.name ?? "")]),
    );
    const q = normalizeName(input.q ?? "");

    const mapped = rows
      .map((row: any) => {
        const thana = thanaById.get(String(row.locationId));
        return {
          ...row,
          locationName: thana ? String(thana.name) : null,
          districtName: thana ? districtById.get(String(thana.parent_id)) ?? null : null,
        };
      })
      .filter((row: any) => {
        if (!q) return true;
        return [row.locationName, row.districtName, row.courierAreaName, row.courierCityName, row.courierZoneName]
          .some((v) => normalizeName(v ?? "").includes(q));
      });

    return { rows: mapped, total, take, skip };
  }

  /**
   * Manual review decision: saves a NEEDS_REVIEW / UNMATCHED provider unit to a
   * chosen master THANA. The unit is re-derived from the synced catalogue, so
   * the client cannot invent provider names or ids. Never touches an existing
   * mapping and keeps one master location per provider+environment.
   */
  async function createManual(input: {
    providerId: string;
    environment: ProviderEnvironment | string;
    unitKey: string;
    locationId: string;
    actor?: MappingActor;
    reason?: string;
  }) {
    if (!input.providerId) throw new MappingError("providerId is required");
    if (!input.unitKey) throw new MappingError("unitKey is required");
    if (!input.locationId) throw new MappingError("locationId is required");

    const result = await preview({
      providerId: input.providerId,
      environment: input.environment,
    });
    const row = result.rows.find((r) => r.unit.key === input.unitKey);
    if (!row) {
      throw new MappingError("Provider unit is not in the current catalogue", 404, "UNIT_NOT_FOUND");
    }
    if (row.decision.status === "ALREADY_MAPPED") {
      throw new MappingError("This provider unit already has a mapping; edit it instead", 409, "ALREADY_MAPPED");
    }
    if (row.decision.status === "AUTO") {
      throw new MappingError("High-confidence matches are saved by apply", 400, "AUTO_MATCH_REQUIRES_APPLY");
    }
    if (!row.unit.areaId) {
      throw new MappingError("Zone has no bookable area rows", 400, "UNIT_NOT_BOOKABLE");
    }

    return insertReviewedMapping({
      providerId: result.providerId,
      environment: result.environment,
      unit: row.unit,
      unitKey: input.unitKey,
      locationId: input.locationId,
      reviewedDecision: row.decision.status,
      reviewedMethod: row.decision.method,
      reviewedReason: row.decision.reason,
      mappingSource: "manual-review",
      actor: input.actor,
      reason: input.reason,
    });
  }

  /**
   * Shared insert path for human-decided mappings (single review + bulk
   * apply). Re-validates the one-thana-per-provider rule at write time and
   * audits every created row. `taken` races surface as P2002/skipped, never
   * as silent overwrites.
   */
  async function insertReviewedMapping(opts: {
    providerId: string;
    environment: ProviderEnvironment;
    unit: ProviderUnit;
    unitKey: string;
    locationId: string;
    reviewedDecision?: string;
    reviewedMethod?: string;
    reviewedReason?: string;
    mappingSource: string;
    actor?: MappingActor;
    reason?: string;
    bulkOperationId?: string;
  }) {
    const location = await db.locations.findFirst({
      where: { id: opts.locationId, level: "THANA" },
      select: { id: true, name: true },
    });
    if (!location) {
      throw new MappingError("Target location must be a THANA-level master location");
    }

    const taken = await db.courierServicableAreas.findFirst({
      where: {
        courierProviderId: opts.providerId,
        environment: opts.environment,
        locationId: opts.locationId,
      },
      select: { id: true },
    });
    if (taken) {
      throw new MappingError(
        "That master location is already mapped for this provider and environment",
        409,
        "LOCATION_ALREADY_MAPPED",
      );
    }

    const { unit } = opts;
    let created: any;
    try {
      created = await db.courierServicableAreas.create({
        data: {
          courierProviderId: opts.providerId,
          environment: opts.environment,
          locationId: opts.locationId,
          courierCityId: unit.cityExternalId,
          courierZoneId: unit.zoneExternalId,
          courierAreaId: unit.areaId,
          courierCityName: unit.cityName,
          courierZoneName: unit.zoneName,
          courierAreaName: unit.name,
          homeDeliveryAvailable: unit.homeDeliveryAvailable,
          pickupAvailable: unit.pickupAvailable,
          legacyUnverified: false,
          isActive: true,
          lastSyncedAt: now(),
          rawData: {
            mappingSource: opts.mappingSource,
            reviewedDecision: opts.reviewedDecision ?? null,
            reviewedMethod: opts.reviewedMethod ?? null,
            reviewedReason: opts.reviewedReason ?? null,
            representativeAreaId: unit.areaId,
            representativeAreaName: unit.areaName,
            zoneGrouped: Boolean(unit.zoneExternalId),
            memberCount: unit.memberCount,
            ...(opts.bulkOperationId ? { bulkOperationId: opts.bulkOperationId } : {}),
          },
        },
      });
    } catch (error: any) {
      if (error?.code === "P2002") {
        throw new MappingError("This provider unit was just mapped by someone else", 409, "ALREADY_MAPPED");
      }
      throw error;
    }
    await auditSoft(
      "COURIER_MAPPING_CREATE",
      String(created.id),
      null,
      {
        providerId: opts.providerId,
        environment: opts.environment,
        locationId: opts.locationId,
        courierAreaId: unit.areaId,
        courierZoneId: unit.zoneExternalId,
        unitKey: opts.unitKey,
        mappingSource: opts.mappingSource,
        reason: opts.reason ?? null,
        ...(opts.bulkOperationId ? { bulkOperationId: opts.bulkOperationId } : {}),
      },
      opts.actor,
    );
    return created;
  }

  /**
   * Full mapping edit: re-point the master thana, activate/deactivate, and
   * verify/un-verify legacy rows — one audited endpoint. At least one change
   * field must be supplied. Never touches the provider-side ids.
   */
  async function updateMapping(input: MappingChangeInput) {
    if (!input.id) throw new MappingError("mapping id is required");
    const environment = envOf(input.environment);
    const hasChange =
      input.locationId !== undefined ||
      input.isActive !== undefined ||
      input.legacyUnverified !== undefined;
    if (!hasChange) throw new MappingError("Nothing to update — supply locationId, isActive or legacyUnverified");

    const mapping = await db.courierServicableAreas.findFirst({ where: { id: input.id } });
    if (!mapping) throw new MappingError("Mapping not found", 404, "MAPPING_NOT_FOUND");
    if (mapping.environment !== environment) {
      throw new EnvironmentMismatchError(String(mapping.environment), environment);
    }

    const data: Record<string, any> = {};
    if (input.locationId !== undefined) {
      const location = await db.locations.findFirst({
        where: { id: input.locationId, level: "THANA" },
        select: { id: true, name: true, parent_id: true },
      });
      if (!location) {
        throw new MappingError("Target location must be a THANA-level master location");
      }
      const clash = await db.courierServicableAreas.findFirst({
        where: {
          courierProviderId: mapping.courierProviderId,
          environment: mapping.environment,
          locationId: input.locationId,
          id: { not: input.id },
        },
        select: { id: true },
      });
      if (clash) {
        throw new MappingError(
          "That master location is already mapped for this provider and environment",
          409,
          "LOCATION_ALREADY_MAPPED",
        );
      }
      data.locationId = input.locationId;
      // Re-pointing at a human-chosen thana counts as a review decision.
      data.legacyUnverified = false;
    }
    if (input.isActive !== undefined) data.isActive = Boolean(input.isActive);
    if (input.legacyUnverified !== undefined) data.legacyUnverified = Boolean(input.legacyUnverified);

    const before = {
      locationId: mapping.locationId,
      isActive: mapping.isActive,
      legacyUnverified: mapping.legacyUnverified,
    };
    const updated = await db.courierServicableAreas.update({
      where: { id: input.id },
      data,
    });
    await auditSoft(
      "COURIER_MAPPING_UPDATE",
      input.id,
      before,
      {
        locationId: updated.locationId,
        isActive: updated.isActive,
        legacyUnverified: updated.legacyUnverified,
        reason: input.reason ?? null,
      },
      input.actor,
    );
    return updated;
  }

  /** Back-compat wrapper: re-point only. */
  async function updateLocation(input: {
    id: string;
    locationId: string;
    environment: ProviderEnvironment | string;
    actor?: MappingActor;
    reason?: string;
  }) {
    return updateMapping(input);
  }

  /**
   * Delete one mapping. The audit row is written BEFORE the delete and the
   * delete aborts if the audit cannot be persisted — a mapping is never
   * removed without a trace. Provider-side catalogue rows are untouched.
   */
  async function deleteMapping(input: {
    id: string;
    environment: ProviderEnvironment | string;
    actor?: MappingActor;
    reason?: string;
  }) {
    if (!input.id) throw new MappingError("mapping id is required");
    const environment = envOf(input.environment);
    const mapping = await db.courierServicableAreas.findFirst({ where: { id: input.id } });
    if (!mapping) throw new MappingError("Mapping not found", 404, "MAPPING_NOT_FOUND");
    if (mapping.environment !== environment) {
      throw new EnvironmentMismatchError(String(mapping.environment), environment);
    }

    await auditRequired(
      "COURIER_MAPPING_DELETE",
      input.id,
      mapping,
      null,
      input.actor,
      { reason: input.reason ?? null },
    );
    await db.courierServicableAreas.delete({ where: { id: input.id } });
    return { id: input.id, deleted: true };
  }

  /**
   * Bulk delete with per-record audit snapshots sharing one bulkOperationId.
   * Every id is re-validated server-side (exists + environment match); unknown
   * or wrong-environment ids are skipped, never deleted. When the injected db
   * supports $transaction the whole batch is atomic.
   */
  async function bulkDeleteMappings(input: {
    ids: string[];
    environment: ProviderEnvironment | string;
    actor?: MappingActor;
    reason?: string;
  }) {
    const environment = envOf(input.environment);
    const ids = [...new Set((input.ids ?? []).map((v) => String(v).trim()).filter(Boolean))];
    if (!ids.length) throw new MappingError("ids must be a non-empty array");
    if (ids.length > 500) throw new MappingError("Bulk delete is limited to 500 mappings per request");

    const bulkOperationId = `bulk-${now().toISOString()}-${Math.random().toString(36).slice(2, 8)}`;

    const run = async (client: MappingDb) => {
      const results: Array<{ id: string; status: "deleted" | "skipped" | "error"; message?: string }> = [];
      for (const id of ids) {
        const mapping = await client.courierServicableAreas.findFirst({ where: { id } });
        if (!mapping) {
          results.push({ id, status: "skipped", message: "Mapping not found" });
          continue;
        }
        if (mapping.environment !== environment) {
          results.push({ id, status: "skipped", message: `Environment mismatch (row is ${mapping.environment})` });
          continue;
        }
        try {
          if (!client.auditLog) {
            throw new MappingError("Audit log is unavailable — refusing bulk delete", 500, "AUDIT_UNAVAILABLE");
          }
          await client.auditLog.create({
            data: {
              userId: input.actor?.userId ?? null,
              action: "COURIER_MAPPING_DELETE",
              entity: ENTITY,
              entityId: id,
              oldData: mapping,
              newData: { bulkOperationId, reason: input.reason ?? null, providerId: mapping.courierProviderId, environment: mapping.environment },
              ipAddress: input.actor?.ipAddress ?? null,
              userAgent: input.actor?.userAgent ?? null,
            },
          });
          await client.courierServicableAreas.delete({ where: { id } });
          results.push({ id, status: "deleted" });
        } catch (err: any) {
          results.push({ id, status: "error", message: err?.message ?? "Delete failed" });
        }
      }
      return results;
    };

    const results = db.$transaction ? await db.$transaction((tx) => run(tx as MappingDb)) : await run(db);
    return {
      bulkOperationId,
      environment,
      requested: ids.length,
      deleted: results.filter((r) => r.status === "deleted").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      errors: results.filter((r) => r.status === "error").length,
      results,
    };
  }

  /** Change history for one mapping from the append-only audit log. */
  async function mappingHistory(mappingId: string) {
    if (!mappingId) throw new MappingError("mapping id is required");
    if (!db.auditLog?.findMany) return { rows: [] };
    const rows = await db.auditLog.findMany({
      where: { entity: ENTITY, entityId: mappingId },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return { rows };
  }

  // ── Master Location Directory ────────────────────────────────────────────
  //
  // Directory-first view: rows are master THANA locations that have a real
  // district parent (test fixtures are parentless and never qualify), with a
  // per-provider mapping status derived from actual courier_serviceable_areas
  // rows plus the dry-run matcher's AUTO/NEEDS_REVIEW signals.

  type CellStatus =
    | "NOT_MAPPED"
    | "AUTO_CANDIDATE"
    | "NEEDS_REVIEW"
    | "MANUALLY_MAPPED"
    | "VERIFIED"
    | "DISABLED"
    | "CONFLICT";

  /** Master-eligible thanas: THANA level with a DISTRICT parent. Parentless
   *  rows are test fixtures or unfinished imports — excluded by construction,
   *  never deleted. */
  async function eligibleThanas() {
    const [thanas, districts] = await Promise.all([
      db.locations.findMany({
        where: { level: "THANA", parent_id: { not: null } },
        select: { id: true, name: true, parent_id: true, external_code: true, updated_at: true },
      }),
      db.locations.findMany({
        where: { level: "DISTRICT" },
        select: { id: true, name: true },
      }),
    ]);
    const districtById = new Map<string, { id: string; name: string }>(
      districts.map((d: any) => [String(d.id), { id: String(d.id), name: String(d.name ?? "") }]),
    );
    return thanas
      .filter((t: any) => districtById.has(String(t.parent_id)))
      .map((t: any) => ({
        id: String(t.id),
        name: String(t.name ?? ""),
        externalCode: t.external_code ?? null,
        updatedAt: t.updated_at ?? null,
        district: districtById.get(String(t.parent_id))!,
      }));
  }

  /** Provider ids that can appear as directory columns: every provider with
   *  mappings or catalogue rows in this environment, enriched with the
   *  provider table's slug/display name when available. */
  async function directoryProviders(environment: ProviderEnvironment) {
    const ids = new Set<string>();
    const [mappings, catalogue] = await Promise.all([
      db.courierServicableAreas.findMany({
        where: { environment },
        select: { courierProviderId: true },
      }),
      db.courierProviderLocation.findMany({
        where: { environment, isPresent: true },
        select: { courierProviderId: true },
      }),
    ]);
    for (const m of mappings) ids.add(String(m.courierProviderId));
    for (const c of catalogue) ids.add(String(c.courierProviderId));

    let meta = new Map<string, any>();
    if (db.courierProviders?.findMany) {
      const providers = await db.courierProviders.findMany({});
      meta = new Map(providers.map((p: any) => [String(p.id), p]));
    }
    return [...ids].sort().map((id) => {
      const p: any = meta.get(id);
      return {
        id,
        slug: p?.slug ?? id,
        name: p?.displayName ?? p?.name ?? id,
      };
    });
  }

  interface ProviderSignals {
    /** locationId → mapping rows (this provider + environment) */
    mappingsByLocation: Map<string, any[]>;
    /** locationId targeted by an AUTO decision */
    autoTargets: Set<string>;
    /** locationId appearing in any NEEDS_REVIEW candidate list */
    reviewTargets: Set<string>;
  }

  /** Runs preview() once per provider and reduces it to per-location signals. */
  async function providerSignals(
    providerIds: string[],
    environment: ProviderEnvironment,
  ): Promise<Map<string, ProviderSignals>> {
    const out = new Map<string, ProviderSignals>();
    const [allMappings] = await Promise.all([
      db.courierServicableAreas.findMany({ where: { environment } }),
    ]);
    const mappingsByProvider = new Map<string, Map<string, any[]>>();
    for (const m of allMappings) {
      const pid = String(m.courierProviderId);
      const lid = String(m.locationId);
      if (!mappingsByProvider.has(pid)) mappingsByProvider.set(pid, new Map());
      const byLoc = mappingsByProvider.get(pid)!;
      if (!byLoc.has(lid)) byLoc.set(lid, []);
      byLoc.get(lid)!.push(m);
    }

    for (const pid of providerIds) {
      const signals: ProviderSignals = {
        mappingsByLocation: mappingsByProvider.get(pid) ?? new Map(),
        autoTargets: new Set(),
        reviewTargets: new Set(),
      };
      try {
        const pv = await preview({ providerId: pid, environment });
        for (const row of pv.rows) {
          const d = row.decision;
          if (d.status === "AUTO" && d.masterLocationId) {
            signals.autoTargets.add(String(d.masterLocationId));
          }
          if (d.status === "NEEDS_REVIEW") {
            for (const c of d.candidates ?? []) signals.reviewTargets.add(String(c.id));
          }
        }
      } catch {
        // A provider without a synced catalogue contributes mapping signals
        // only — preview failure must not break the directory.
      }
      out.set(pid, signals);
    }
    return out;
  }

  function cellStatusFor(
    signals: ProviderSignals | undefined,
    locationId: string,
  ): CellStatus {
    const maps = signals?.mappingsByLocation.get(locationId) ?? [];
    const active = maps.filter((m: any) => m.isActive !== false);
    if (active.length > 1) return "CONFLICT";
    if (maps.length > 1) return "CONFLICT";
    if (maps.length === 1) {
      const m: any = maps[0];
      if (m.isActive === false) return "DISABLED";
      if (m.legacyUnverified) return "NEEDS_REVIEW";
      const source = (m.rawData as any)?.mappingSource;
      return source === "manual-review" || source === "bulk-review" ? "MANUALLY_MAPPED" : "VERIFIED";
    }
    if (signals?.autoTargets.has(locationId)) return "AUTO_CANDIDATE";
    if (signals?.reviewTargets.has(locationId)) return "NEEDS_REVIEW";
    return "NOT_MAPPED";
  }

  /** Attention ordering for the overall roll-up: conflicts and review work
   *  first, then candidates, then untouched rows, then completed work. */
  const OVERALL_RANK: Record<CellStatus, number> = {
    CONFLICT: 0,
    NEEDS_REVIEW: 1,
    AUTO_CANDIDATE: 2,
    NOT_MAPPED: 3,
    DISABLED: 4,
    MANUALLY_MAPPED: 5,
    VERIFIED: 6,
  };

  function overallOf(cells: CellStatus[]): CellStatus {
    if (!cells.length) return "NOT_MAPPED";
    let best = cells[0];
    for (const c of cells) if (OVERALL_RANK[c] < OVERALL_RANK[best]) best = c;
    return best;
  }

  async function directory(input: {
    environment: ProviderEnvironment | string;
    q?: string;
    districtId?: string;
    providerId?: string;
    status?: string;
    page?: number;
    take?: number;
  }) {
    const environment = envOf(input.environment);
    const take = Math.min(Math.max(input.take ?? 25, 1), 100);
    const page = Math.max(input.page ?? 1, 1);
    const q = normalizeName(input.q ?? "");

    const providers = await directoryProviders(environment);
    const [thanas, signals] = await Promise.all([
      eligibleThanas(),
      providerSignals(providers.map((p) => p.id), environment),
    ]);

    // Latest mapping touch per location (current environment, any provider).
    const envMappings = await db.courierServicableAreas.findMany({
      where: { environment },
      select: { locationId: true, lastSyncedAt: true },
    });
    const lastTouch = new Map<string, any>();
    for (const m of envMappings) {
      const lid = String(m.locationId);
      const prev = lastTouch.get(lid);
      if (!prev || (m.lastSyncedAt && prev < m.lastSyncedAt)) lastTouch.set(lid, m.lastSyncedAt);
    }

    const providerIds = providers.map((p) => p.id);
    const wantedProvider = input.providerId ? String(input.providerId) : null;
    const wantedStatus = input.status && input.status !== "ALL" ? String(input.status) : null;

    let rows = thanas.map((t) => {
      const cells: Record<string, CellStatus> = {};
      for (const pid of providerIds) cells[pid] = cellStatusFor(signals.get(pid), t.id);
      const cellList = providerIds.map((pid) => cells[pid]);
      const mappedProviders = cellList.filter((s) => s !== "NOT_MAPPED").length;
      return {
        id: t.id,
        name: t.name,
        externalCode: t.externalCode,
        districtId: t.district.id,
        districtName: t.district.name,
        overall: overallOf(cellList),
        mappedProviders,
        cells,
        lastMappingAt: lastTouch.get(t.id) ?? null,
        updatedAt: t.updatedAt ?? null,
      };
    });

    const stats = {
      total: rows.length,
      notMapped: rows.filter((r) => r.overall === "NOT_MAPPED").length,
      autoCandidate: rows.filter((r) => r.overall === "AUTO_CANDIDATE").length,
      needsReview: rows.filter((r) => r.overall === "NEEDS_REVIEW").length,
      conflict: rows.filter((r) => r.overall === "CONFLICT").length,
      inProgress: rows.filter((r) => r.mappedProviders > 0).length,
    };

    if (input.districtId) {
      rows = rows.filter((r) => r.districtId === String(input.districtId));
    }
    if (q) {
      rows = rows.filter((r) =>
        normalizeName(r.name).includes(q) ||
        normalizeName(r.districtName).includes(q) ||
        normalizeName(r.externalCode ?? "").includes(q),
      );
    }
    if (wantedStatus) {
      rows = rows.filter((r) =>
        wantedProvider
          ? r.cells[wantedProvider] === wantedStatus
          : r.overall === wantedStatus,
      );
    }

    const total = rows.length;
    const pageRows = rows.slice((page - 1) * take, page * take);

    const districtOptions = [...new Map(
      thanas.map((t) => [t.district.id, { id: t.district.id, name: t.district.name }]),
    ).values()].sort((a, b) => a.name.localeCompare(b.name));

    return {
      environment,
      providers,
      providerIds,
      districts: districtOptions,
      rows: pageRows,
      total,
      page,
      take,
      stats,
    };
  }

  async function directoryDetail(locationId: string, requestedEnvironment: ProviderEnvironment | string) {
    if (!locationId) throw new MappingError("locationId is required");
    const environment = envOf(requestedEnvironment);

    const thana = await db.locations.findFirst({
      where: { id: locationId, level: "THANA" },
      select: { id: true, name: true, parent_id: true, external_code: true, updated_at: true },
    });
    if (!thana) throw new MappingError("Master location not found", 404, "LOCATION_NOT_FOUND");
    const district = thana.parent_id
      ? await db.locations.findFirst({
          where: { id: String(thana.parent_id), level: "DISTRICT" },
          select: { id: true, name: true },
        })
      : null;

    const [providers, allMappings] = await Promise.all([
      directoryProviders(environment),
      db.courierServicableAreas.findMany({ where: { locationId } }),
    ]);
    const signals = await providerSignals(providers.map((p) => p.id), environment);

    // Candidate provider units: AUTO/NEEDS_REVIEW rows that point at or
    // consider this master location, plus every unit inside the same district
    // so the admin can pick manually. Capped to keep the payload small.
    const candidatesByProvider = new Map<string, any[]>();
    const districtNorm = normalizeName(district?.name ?? "");
    for (const pid of providers.map((p) => p.id)) {
      try {
        const pv = await preview({ providerId: pid, environment });
        const hits: any[] = [];
        for (const row of pv.rows) {
          const d = row.decision;
          const pointsHere =
            d.masterLocationId === locationId ||
            (d.candidates ?? []).some((c: any) => String(c.id) === locationId);
          const inDistrict =
            districtNorm && normalizeName(row.unit.cityName ?? "") === districtNorm;
          if (pointsHere || inDistrict) {
            hits.push({
              unit: row.unit,
              decision: d,
              existingMappingId: row.existingMappingId,
              pointsHere: Boolean(pointsHere),
            });
          }
        }
        candidatesByProvider.set(
          pid,
          hits.sort((a, b) => Number(b.pointsHere) - Number(a.pointsHere)).slice(0, 200),
        );
      } catch {
        candidatesByProvider.set(pid, []);
      }
    }

    const mappingIds = allMappings.map((m: any) => String(m.id));
    const history =
      mappingIds.length && db.auditLog?.findMany
        ? await db.auditLog.findMany({
            where: { entity: ENTITY, entityId: { in: mappingIds } },
            orderBy: { createdAt: "desc" },
            take: 100,
          })
        : [];

    return {
      location: {
        id: thana.id,
        name: thana.name,
        externalCode: thana.external_code ?? null,
        districtId: district?.id ?? null,
        districtName: district?.name ?? null,
        updatedAt: thana.updated_at ?? null,
      },
      environment,
      providers: providers.map((p) => {
        const pid = p.id;
        const sig = signals.get(pid);
        const maps = sig?.mappingsByLocation.get(locationId) ?? [];
        return {
          ...p,
          status: cellStatusFor(sig, locationId),
          mappings: allMappings
            .filter((m: any) => String(m.courierProviderId) === pid)
            .map((m: any) => ({
              id: m.id,
              environment: m.environment,
              courierAreaId: m.courierAreaId,
              courierZoneId: m.courierZoneId,
              courierCityId: m.courierCityId,
              courierAreaName: m.courierAreaName,
              courierZoneName: m.courierZoneName,
              courierCityName: m.courierCityName,
              homeDeliveryAvailable: m.homeDeliveryAvailable,
              pickupAvailable: m.pickupAvailable,
              isActive: m.isActive,
              legacyUnverified: m.legacyUnverified,
              lastSyncedAt: m.lastSyncedAt,
              rawData: m.rawData ?? null,
            })),
          candidates: candidatesByProvider.get(pid) ?? [],
          mappingCount: maps.length,
        };
      }),
      history,
    };
  }

  /**
   * Bulk human-decided mapping: explicit (unitKey → locationId) pairs for one
   * provider+environment. Every pair is revalidated server-side against the
   * current catalogue; per-row results are returned so partial success is
   * visible. AUTO decisions are allowed here because each pair is an explicit
   * admin choice (unlike apply(), which only trusts the matcher).
   */
  async function bulkApply(input: {
    providerId: string;
    environment: ProviderEnvironment | string;
    items: Array<{ unitKey: string; locationId: string }>;
    actor?: MappingActor;
    reason?: string;
  }) {
    if (!input.providerId) throw new MappingError("providerId is required");
    const environment = envOf(input.environment);
    const items = (input.items ?? [])
      .map((i) => ({ unitKey: String(i?.unitKey ?? "").trim(), locationId: String(i?.locationId ?? "").trim() }))
      .filter((i) => i.unitKey && i.locationId);
    if (!items.length) throw new MappingError("items must be a non-empty array of {unitKey, locationId}");
    if (items.length > 200) throw new MappingError("Bulk apply is limited to 200 mappings per request");

    const bulkOperationId = `bulk-${now().toISOString()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await preview({ providerId: input.providerId, environment });
    const byKey = new Map(result.rows.map((r) => [r.unit.key, r]));

    const seenUnits = new Set<string>();
    const seenLocations = new Set<string>();
    const outcomes: Array<{
      unitKey: string;
      locationId: string;
      status: "created" | "skipped" | "error";
      message?: string;
      mappingId?: string;
    }> = [];

    for (const item of items) {
      try {
        if (seenUnits.has(item.unitKey)) {
          outcomes.push({ ...item, status: "skipped", message: "Duplicate unitKey in this batch" });
          continue;
        }
        if (seenLocations.has(item.locationId)) {
          outcomes.push({ ...item, status: "skipped", message: "Duplicate locationId in this batch" });
          continue;
        }
        seenUnits.add(item.unitKey);
        seenLocations.add(item.locationId);

        const row = byKey.get(item.unitKey);
        if (!row) {
          outcomes.push({ ...item, status: "skipped", message: "Provider unit not in current catalogue" });
          continue;
        }
        if (row.decision.status === "ALREADY_MAPPED") {
          outcomes.push({ ...item, status: "skipped", message: "Provider unit already has a mapping" });
          continue;
        }
        if (!row.unit.areaId) {
          outcomes.push({ ...item, status: "skipped", message: "Zone has no bookable area rows" });
          continue;
        }

        const created = await insertReviewedMapping({
          providerId: input.providerId,
          environment,
          unit: row.unit,
          unitKey: item.unitKey,
          locationId: item.locationId,
          reviewedDecision: row.decision.status,
          reviewedMethod: row.decision.method,
          reviewedReason: row.decision.reason,
          mappingSource: "bulk-review",
          actor: input.actor,
          reason: input.reason,
          bulkOperationId,
        });
        outcomes.push({ ...item, status: "created", mappingId: String(created.id) });
      } catch (err: any) {
        outcomes.push({
          ...item,
          status: err instanceof MappingError && err.code === "LOCATION_ALREADY_MAPPED" ? "skipped" : "error",
          message: err?.message ?? "Save failed",
        });
      }
    }

    await auditSoft(
      "COURIER_MAPPING_BULK_APPLY",
      `${input.providerId}:${environment}`,
      null,
      {
        providerId: input.providerId,
        environment,
        bulkOperationId,
        requested: items.length,
        created: outcomes.filter((o) => o.status === "created").length,
        skipped: outcomes.filter((o) => o.status === "skipped").length,
        errors: outcomes.filter((o) => o.status === "error").length,
        reason: input.reason ?? null,
      },
      input.actor,
      { bulkOperationId },
    );

    return {
      providerId: input.providerId,
      environment,
      bulkOperationId,
      requested: items.length,
      created: outcomes.filter((o) => o.status === "created").length,
      skipped: outcomes.filter((o) => o.status === "skipped").length,
      errors: outcomes.filter((o) => o.status === "error").length,
      results: outcomes,
    };
  }

  async function masterLocations(input: { q?: string; take?: number } = {}) {
    const take = Math.min(Math.max(input.take ?? 50, 1), 100);
    const where: any = { level: "THANA" };
    if (input.q?.trim()) where.name = { contains: input.q.trim(), mode: "insensitive" };
    const [thanas, districts] = await Promise.all([
      db.locations.findMany({
        where,
        orderBy: { name: "asc" },
        take,
        select: { id: true, name: true, parent_id: true },
      }),
      db.locations.findMany({ where: { level: "DISTRICT" }, select: { id: true, name: true } }),
    ]);
    const districtById = new Map<string, string>(
      districts.map((d: any) => [d.id, String(d.name ?? "")]),
    );
    return thanas.map((t: any) => ({
      id: t.id,
      name: t.name,
      districtId: t.parent_id,
      districtName: districtById.get(String(t.parent_id)) ?? null,
    }));
  }

  return {
    preview,
    apply,
    createManual,
    list,
    updateLocation,
    updateMapping,
    deleteMapping,
    bulkDeleteMappings,
    mappingHistory,
    directory,
    directoryDetail,
    bulkApply,
    masterLocations,
  };
}

export const mappingService = createMappingService({ db: prisma as any });
