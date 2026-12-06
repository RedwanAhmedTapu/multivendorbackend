// src/modules/courier/providers/redx.adapter.ts
//
// RedX exposes ONE flat area list (`GET /areas`) with no pagination and no
// parent ids — each row carries `district_name` instead. The adapter chunks
// that list in memory and checkpoints by offset, so resume re-reads at most
// one chunk.
//
// Identity: `id` — stable across list calls.
// Hierarchy risk (documented, used by Phase 2 matching): the parent is a NAME
// (`district_name`), not an id, so hierarchy validation must compare names and
// a district rename would surface as "needs review", never as a silent match.

import type {
  CourierProviderAdapter,
  LocationFetchContext,
  LocationPage,
  NormalizedProviderLocation,
  ProviderCapabilities,
  ProviderEnvironment,
  SyncCheckpoint,
} from "./adapter.types.ts";
import { ProviderProtocolError, ProviderTemporaryError } from "./adapter.types.ts";

export interface RedxTransport {
  redxGetAreas(
    courierProviderId: string,
    filters?: { post_code?: number; district_name?: string },
    environment?: ProviderEnvironment,
  ): Promise<any>;
}

export const REDX_CAPABILITIES: ProviderCapabilities = {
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

interface RedxCheckpoint extends SyncCheckpoint {
  offset: number;
}

export const REDX_PAGE_SIZE = 100;

function levelOf(row: any): NormalizedProviderLocation["level"] {
  if (row?.is_division) return "DIVISION";
  if (row?.is_district) return "DISTRICT";
  return "THANA";
}

export function createRedxAdapter(transport: RedxTransport): CourierProviderAdapter {
  async function fetchLocationPage(ctx: LocationFetchContext): Promise<LocationPage> {
    const offset = ((ctx.checkpoint as RedxCheckpoint | null)?.offset ?? 0);

    let payload: any;
    try {
      payload = await transport.redxGetAreas(ctx.courierProviderId, undefined, ctx.environment);
    } catch (err) {
      throw new ProviderTemporaryError(`RedX area list failed: ${(err as Error).message}`);
    }

    const areas = payload?.areas;
    if (!Array.isArray(areas)) {
      throw new ProviderProtocolError("RedX area response had no `areas` list");
    }

    const slice = areas.slice(offset, offset + REDX_PAGE_SIZE);
    const items: NormalizedProviderLocation[] = [];
    for (const a of slice) {
      const id = Number(a?.id);
      const name = String(a?.name ?? "").trim();
      if (!Number.isInteger(id) || id <= 0 || !name) continue;
      const district = a?.district_name != null ? String(a.district_name) : null;
      items.push({
        externalId: String(id),
        externalParentId: district, // RedX has no parent id — name is the only link
        level: levelOf(a),
        name,
        cityName: district,
        zoneName: null,
        areaName: name,
        providerCode: a?.post_code != null ? String(a.post_code) : null,
        homeDeliveryAvailable: true,
        pickupAvailable: false,
        raw: a,
      });
    }

    const consumed = offset + slice.length;
    const nextCheckpoint: SyncCheckpoint | null =
      consumed < areas.length ? { offset: consumed } : null;

    return { items, nextCheckpoint };
  }

  return {
    slug: "redx",
    displayName: "RedX",
    capabilities: REDX_CAPABILITIES,
    fetchLocationPage,
    connection: {
      readOnlyLabel: "area list",
      supportsSandbox: true,
      // RedX auth is a saved API-ACCESS-TOKEN, so there is no token step.
      async readOnly(providerId: string, env: ProviderEnvironment) {
        const payload = await transport.redxGetAreas(providerId, undefined, env);
        const areas = payload?.areas;
        if (!Array.isArray(areas)) {
          throw new ProviderProtocolError("RedX area response had no `areas` list");
        }
        return { count: areas.length };
      },
    },
  };
}
