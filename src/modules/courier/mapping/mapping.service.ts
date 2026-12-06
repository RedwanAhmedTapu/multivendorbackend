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
    create(args: any): Promise<any>;
    update(args: any): Promise<any>;
    count(args?: any): Promise<number>;
  };
  locations: {
    findMany(args?: any): Promise<any[]>;
    findFirst(args?: any): Promise<any | null>;
  };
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
  }) {
    if (!input.providerId) throw new MappingError("providerId is required");
    const environment = envOf(input.environment);
    const take = Math.min(Math.max(input.take ?? 100, 1), 200);
    const skip = Math.max(input.skip ?? 0, 0);

    const [rows, total, thanas, districts] = await Promise.all([
      db.courierServicableAreas.findMany({
        where: { courierProviderId: input.providerId, environment },
        orderBy: [{ legacyUnverified: "asc" }, { lastSyncedAt: "desc" }],
        take,
        skip,
      }),
      db.courierServicableAreas.count({
        where: { courierProviderId: input.providerId, environment },
      }),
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

    const location = await db.locations.findFirst({
      where: { id: input.locationId, level: "THANA" },
      select: { id: true, name: true },
    });
    if (!location) {
      throw new MappingError("Target location must be a THANA-level master location");
    }

    const taken = await db.courierServicableAreas.findFirst({
      where: {
        courierProviderId: result.providerId,
        environment: result.environment,
        locationId: input.locationId,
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

    const { unit } = row;
    try {
      return await db.courierServicableAreas.create({
        data: {
          courierProviderId: result.providerId,
          environment: result.environment,
          locationId: input.locationId,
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
            mappingSource: "manual-review",
            reviewedDecision: row.decision.status,
            reviewedMethod: row.decision.method,
            reviewedReason: row.decision.reason,
            representativeAreaId: unit.areaId,
            representativeAreaName: unit.areaName,
            zoneGrouped: Boolean(unit.zoneExternalId),
            memberCount: unit.memberCount,
          },
        },
      });
    } catch (error: any) {
      if (error?.code === "P2002") {
        throw new MappingError("This provider unit was just mapped by someone else", 409, "ALREADY_MAPPED");
      }
      throw error;
    }
  }

  async function updateLocation(input: {
    id: string;
    locationId: string;
    environment: ProviderEnvironment | string;
  }) {
    if (!input.id) throw new MappingError("mapping id is required");
    if (!input.locationId) throw new MappingError("locationId is required");
    const environment = envOf(input.environment);

    const mapping = await db.courierServicableAreas.findFirst({ where: { id: input.id } });
    if (!mapping) throw new MappingError("Mapping not found", 404, "MAPPING_NOT_FOUND");
    if (mapping.environment !== environment) {
      throw new EnvironmentMismatchError(String(mapping.environment), environment);
    }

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
      },
      select: { id: true },
    });
    if (clash && String(clash.id) !== input.id) {
      throw new MappingError(
        "That master location is already mapped for this provider and environment",
        409,
        "LOCATION_ALREADY_MAPPED",
      );
    }

    const updated = await db.courierServicableAreas.update({
      where: { id: input.id },
      data: { locationId: input.locationId, legacyUnverified: false },
    });
    return updated;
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

  return { preview, apply, createManual, list, updateLocation, masterLocations };
}

export const mappingService = createMappingService({ db: prisma as any });
