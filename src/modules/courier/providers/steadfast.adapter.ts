// src/modules/courier/providers/steadfast.adapter.ts
//
// Steadfast is the reference case for "do not force a provider to implement
// what it does not have": it declares NO location list, NO store list and NO
// live quote API. The hub therefore prices Steadfast exclusively from stored
// pricing rules (Phase 4) and never invents locations for it.
//
// It DOES have booking, tracking and a return-request endpoint. There is no
// separate sandbox host, so a SANDBOX connection test is refused before any
// network call.

import type {
  CourierProviderAdapter,
  LocationFetchContext,
  LocationPage,
  ProviderCapabilities,
  ProviderEnvironment,
} from "./adapter.types.ts";
import {
  CapabilityNotSupportedError,
  ProviderAuthError,
  ProviderProtocolError,
  ProviderRateLimitError,
  ProviderTemporaryError,
} from "./adapter.types.ts";

export const STEADFAST_CAPABILITIES: ProviderCapabilities = {
  supportsLocationSync: false,
  supportsStoreSync: false,
  supportsLiveQuote: false,
  supportsPricingRules: true,
  supportsBooking: true,
  supportsTracking: true,
  supportsWebhook: false, // no Steadfast webhook route exists
  supportsCancellation: false,
  supportsReturnShipment: true, // POST /create_return_request
  locationSyncStrategy: "NONE",
  locationPagination: "NONE",
  locationIdentity: "NONE",
};

export interface SteadfastTransport {
  steadfastGetBalance(
    courierProviderId: string,
    environment?: ProviderEnvironment,
  ): Promise<{ status?: number | string; current_balance?: number | string }>;
}

function assertBalanceShape(body: any): void {
  const status = Number(body?.status);
  if (status === 401 || status === 403) {
    throw new ProviderAuthError("Steadfast rejected the saved Api-Key/Secret-Key");
  }
  if (status === 429) {
    throw new ProviderRateLimitError("Steadfast rate limit hit during balance check", 1000);
  }
  if (status >= 500) {
    throw new ProviderTemporaryError(`Steadfast balance check failed with status ${status}`);
  }
  if (status !== 200) {
    throw new ProviderProtocolError(`Steadfast balance check returned status ${body?.status}`);
  }
  if (!Number.isFinite(Number(body?.current_balance))) {
    throw new ProviderProtocolError("Steadfast balance response had no current_balance");
  }
}

export function createSteadfastAdapter(transport?: SteadfastTransport): CourierProviderAdapter {
  return {
    slug: "steadfast",
    displayName: "Steadfast",
    capabilities: STEADFAST_CAPABILITIES,
    async fetchLocationPage(_ctx: LocationFetchContext): Promise<LocationPage> {
      throw new CapabilityNotSupportedError("steadfast", "supportsLocationSync");
    },
    connection: {
      readOnlyLabel: "balance check",
      supportsSandbox: false,
      async readOnly(providerId: string, env: ProviderEnvironment) {
        if (!transport) {
          throw new ProviderProtocolError("Steadfast balance transport is not wired");
        }
        const body = await transport.steadfastGetBalance(providerId, env);
        assertBalanceShape(body);
        return { count: null };
      },
    },
  };
}
