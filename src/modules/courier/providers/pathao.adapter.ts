// src/modules/courier/providers/pathao.adapter.ts
//
// Pathao's location API is a nested hierarchy (city → zone → area) with no
// pagination. The adapter walks it and emits ONE page per zone (that zone's
// areas), so the sync engine's checkpoint is always a small JSON object and a
// restart re-reads only the zone it was in.
//
// Identity: `area_id` — stable across list calls.
//
// The transport is injected so tests never touch the network and never need
// the credential machinery in courier.service.ts.

import type {
  CourierProviderAdapter,
  LocationFetchContext,
  LocationPage,
  NormalizedProviderLocation,
  ProviderCapabilities,
  ProviderEnvironment,
  SyncCheckpoint,
} from "./adapter.types.ts";
import {
  ProviderProtocolError,
  ProviderTemporaryError,
} from "./adapter.types.ts";

export interface PathaoTransport {
  /** Optional so existing sync-only fakes keep compiling; the real
   *  courier.service.ts transport always provides it. */
  pathaoIssueToken?(
    courierProviderId: string,
    environment?: ProviderEnvironment,
  ): Promise<{ expires_in?: number | null; access_token?: string }>;
  pathaoGetCities(courierProviderId: string, environment?: ProviderEnvironment): Promise<any>;
  pathaoGetZones(
    courierProviderId: string,
    cityId: number,
    environment?: ProviderEnvironment,
  ): Promise<any>;
  pathaoGetAreas(
    courierProviderId: string,
    zoneId: number,
    environment?: ProviderEnvironment,
  ): Promise<any>;
}

export const PATHAO_CAPABILITIES: ProviderCapabilities = {
  supportsLocationSync: true,
  supportsStoreSync: true,
  supportsLiveQuote: true,
  supportsPricingRules: true,
  supportsBooking: true,
  supportsTracking: true,
  supportsWebhook: true,
  supportsCancellation: false, // platform-side cancel only
  supportsReturnShipment: false,
  locationSyncStrategy: "FULL_ONLY",
  locationPagination: "NESTED_PARENT",
  locationIdentity: "STABLE_PROVIDER_ID",
};

interface NamedRef {
  id: number;
  name: string;
}

interface PathaoSyncOptions {
  /** Provider city ids to sync. Absent = the whole catalogue. */
  cityIds?: number[];
}

interface PathaoCheckpoint extends SyncCheckpoint {
  cities: NamedRef[];
  cityIdx: number;
  /** Which single provider request the next page performs. Absent on
   *  checkpoints written before the traversal was split into single calls. */
  phase?: "ZONES" | "AREAS";
  zones?: NamedRef[];
  zoneIdx?: number;
  /** Carried through every checkpoint so a resume keeps the filter. */
  syncOptions?: PathaoSyncOptions;
}

/** The city filter stored in the run's first checkpoint. Returns null for
 *  "whole catalogue"; malformed values degrade to no filter. */
function cityFilterOf(checkpoint: unknown): number[] | null {
  const raw = (checkpoint as any)?.syncOptions?.cityIds;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ids = [
    ...new Set(
      raw.filter(
        (v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0,
      ),
    ),
  ];
  return ids.length ? ids : null;
}

function rowsOf(response: any): any[] {
  const rows = response?.data?.data ?? response?.data ?? response;
  if (!Array.isArray(rows)) {
    throw new ProviderProtocolError("Pathao location response was not a list");
  }
  return rows;
}

function toNumberId(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ProviderProtocolError(`Pathao ${label} id was not a positive integer`);
  }
  return n;
}

export function createPathaoAdapter(transport: PathaoTransport): CourierProviderAdapter {
  async function listCities(providerId: string, env: ProviderEnvironment): Promise<NamedRef[]> {
    return rowsOf(await transport.pathaoGetCities(providerId, env)).map((c: any) => ({
      id: toNumberId(c?.city_id, "city"),
      name: String(c?.city_name ?? c?.name ?? ""),
    }));
  }

  async function listZones(
    providerId: string,
    env: ProviderEnvironment,
    cityId: number,
  ): Promise<NamedRef[]> {
    return rowsOf(await transport.pathaoGetZones(providerId, cityId, env)).map((z: any) => ({
      id: toNumberId(z?.zone_id, "zone"),
      name: String(z?.zone_name ?? z?.name ?? ""),
    }));
  }

  /**
   * One provider request per page.
   *
   * The previous version chained city-list → zone-list → area-list inside a
   * single page. The sandbox answers each call in ~20s, so page one needed
   * ~40s and always exceeded the 30s page budget. Each phase now does exactly
   * one HTTP call and hands the next phase back through the checkpoint, so the
   * page budget only has to cover a single request.
   */
  async function fetchLocationPage(ctx: LocationFetchContext): Promise<LocationPage> {
    const { courierProviderId, environment } = ctx;
    const cp = (ctx.checkpoint as PathaoCheckpoint | null) ?? null;
    // Normalized filter, carried into every checkpoint this page writes.
    const filter = cityFilterOf(cp);
    const syncOptions: PathaoSyncOptions | undefined = filter ? { cityIds: filter } : undefined;

    if (!cp || !Array.isArray(cp.cities)) {
      // First page (or a seeded checkpoint with only syncOptions): fetch the
      // city list once, then drop every city the admin did not select. Cities
      // outside the filter never get a zone or area request.
      const all = await listCities(courierProviderId, environment);
      const cities = filter ? all.filter((c) => filter.includes(c.id)) : all;
      const next: PathaoCheckpoint = {
        cities,
        cityIdx: 0,
        phase: "ZONES",
        ...(syncOptions ? { syncOptions } : {}),
      };
      return { items: [], nextCheckpoint: next as SyncCheckpoint };
    }

    const { cities } = cp;
    if (cp.cityIdx >= cities.length) {
      return { items: [], nextCheckpoint: null };
    }
    const city = cities[cp.cityIdx];

    // Checkpoints written before the split have no phase.
    const phase = cp.phase ?? (cp.zones ? "AREAS" : "ZONES");

    if (phase === "ZONES") {
      const zones = await listZones(courierProviderId, environment, city.id);
      // Zones are the provider's mapping level (zone → master THANA). The
      // "zone:" prefix keeps zone ids from colliding with area ids in the
      // (provider, externalId, environment) identity used by the sync engine.
      const items: NormalizedProviderLocation[] = zones.map((z) => ({
        externalId: `zone:${z.id}`,
        externalParentId: String(city.id),
        level: "ZONE",
        name: z.name,
        cityExternalId: String(city.id),
        cityName: city.name,
        zoneExternalId: String(z.id),
        zoneName: z.name,
      }));
      const next: PathaoCheckpoint = {
        cities,
        cityIdx: cp.cityIdx,
        phase: "AREAS",
        zones,
        zoneIdx: 0,
        ...(syncOptions ? { syncOptions } : {}),
      };
      return { items, nextCheckpoint: next as SyncCheckpoint };
    }

    const zones = cp.zones ?? [];
    const zoneIdx = cp.zoneIdx ?? 0;
    if (zoneIdx >= zones.length) {
      // City exhausted: advance without spending a provider request.
      const next: PathaoCheckpoint = {
        cities,
        cityIdx: cp.cityIdx + 1,
        phase: "ZONES",
        ...(syncOptions ? { syncOptions } : {}),
      };
      return { items: [], nextCheckpoint: next as SyncCheckpoint };
    }

    const zone = zones[zoneIdx];
    let rows: any[];
    try {
      rows = rowsOf(await transport.pathaoGetAreas(courierProviderId, zone.id, environment));
    } catch (err) {
      if (err instanceof ProviderProtocolError) throw err;
      throw new ProviderTemporaryError(
        `Pathao area list failed for city ${city.id}, zone ${zone.id}: ${(err as Error).message}`,
      );
    }

    const items: NormalizedProviderLocation[] = [];
    for (const a of rows) {
      const areaId = Number(a?.area_id);
      const name = String(a?.area_name ?? a?.name ?? "").trim();
      if (!Number.isInteger(areaId) || areaId <= 0 || !name) continue;
      items.push({
        externalId: String(areaId),
        externalParentId: String(zone.id),
        // Areas are booking ids only; the ZONE row is the mapping unit.
        level: "AREA",
        name,
        cityExternalId: String(city.id),
        zoneExternalId: String(zone.id),
        areaExternalId: String(areaId),
        cityName: city.name,
        zoneName: zone.name,
        areaName: name,
        providerCode: a?.post_code != null ? String(a.post_code) : null,
        homeDeliveryAvailable: a?.home_delivery_available ?? true,
        pickupAvailable: a?.pickup_available ?? false,
        raw: a,
      });
    }

    const next: PathaoCheckpoint =
      zoneIdx + 1 < zones.length
        ? {
            cities,
            cityIdx: cp.cityIdx,
            phase: "AREAS",
            zones,
            zoneIdx: zoneIdx + 1,
            ...(syncOptions ? { syncOptions } : {}),
          }
        : {
            cities,
            cityIdx: cp.cityIdx + 1,
            phase: "ZONES",
            ...(syncOptions ? { syncOptions } : {}),
          };
    return { items, nextCheckpoint: next as SyncCheckpoint };
  }

  return {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: PATHAO_CAPABILITIES,
    // The sandbox takes ~20s per call; 60s leaves headroom without hiding a
    // genuinely dead endpoint.
    pageTimeoutMs: 60_000,
    fetchLocationPage,
    /** One city-list request for the admin sync filter. */
    listSyncCities(providerId: string, env: ProviderEnvironment) {
      return listCities(providerId, env);
    },
    connection: {
      readOnlyLabel: "city list",
      supportsSandbox: true,
      // The OAuth issue-token POST creates no order/booking/pickup: it only
      // exchanges the saved password grant for an access token, which
      // courier.service.ts persists encrypted on the credential row.
      async issueToken(providerId: string, env: ProviderEnvironment) {
        if (!transport.pathaoIssueToken) {
          throw new ProviderProtocolError("Pathao token issuance is not wired on this transport");
        }
        const issued = await transport.pathaoIssueToken(providerId, env);
        const expiresInSeconds = Number(issued?.expires_in);
        return {
          expiresInSeconds:
            Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : null,
        };
      },
      async readOnly(providerId: string, env: ProviderEnvironment) {
        const rows = rowsOf(await transport.pathaoGetCities(providerId, env));
        return { count: rows.length };
      },
    },
  };
}
