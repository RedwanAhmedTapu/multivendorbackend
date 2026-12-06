// src/modules/courier/providers/adapter.types.ts
//
// The provider-independent contract for the Courier Integration Hub.
//
// Every provider is described by exactly one adapter that declares what it can
// do. Nothing outside `providers/` may branch on a provider name: the sync
// engine, the pricing engine and the admin UI read capabilities from here.
// Adding a provider = one new adapter file + one registry entry.
//
// The adapter owns everything provider-specific: authentication, pagination,
// rate limits, weight units, response shapes. It emits only the normalized
// types below.

export type ProviderEnvironment = "SANDBOX" | "PRODUCTION";

/** Normalized hierarchy level of a provider location row. */
export type ProviderLocationLevel =
  | "COUNTRY"
  | "DIVISION"
  | "DISTRICT"
  | "ZONE"
  | "THANA"
  | "UNION"
  | "STORE"
  | "AREA";

/**
 * How a provider's location list can be traversed.
 *   FULL_ONLY            — one complete listing, no incremental endpoint.
 *   FULL_AND_INCREMENTAL — the adapter can ask for changes since a marker.
 *   NONE                 — the provider exposes no location list at all.
 */
export type LocationSyncStrategy = "FULL_ONLY" | "FULL_AND_INCREMENTAL" | "NONE";

/**
 * How pages are produced.
 *   PAGE          — offset/limit or page-number requests.
 *   CURSOR        — opaque cursor returned by the provider.
 *   NESTED_PARENT — no pagination; the adapter walks a parent hierarchy
 *                   (city → zone → area) and emits one page per parent.
 *   NONE          — no listing.
 */
export type LocationPagination = "PAGE" | "CURSOR" | "NESTED_PARENT" | "NONE";

/**
 * What the adapter can use as a stable external identifier.
 *   STABLE_PROVIDER_ID        — the provider returns an id that is stable
 *                               across list calls (Pathao area_id, RedX area id).
 *   COMPOSITE_NAME_HIERARCHY  — no id; identity is name + parent path. Risk:
 *                               a provider rename looks like a new location
 *                               (an old row would be deactivated, not deleted).
 *   NONE                      — not applicable (provider has no location list).
 */
export type LocationIdentityStrategy =
  | "STABLE_PROVIDER_ID"
  | "COMPOSITE_NAME_HIERARCHY"
  | "NONE";

export interface ProviderCapabilities {
  supportsLocationSync: boolean;
  supportsStoreSync: boolean;
  supportsLiveQuote: boolean;
  /** Stored pricing rules always apply; this records whether the provider MAY
   *  also be priced by rules (phase-4 resolution order). */
  supportsPricingRules: boolean;
  supportsBooking: boolean;
  supportsTracking: boolean;
  supportsWebhook: boolean;
  /** A real provider-side cancellation API. Local-only cancel does not count. */
  supportsCancellation: boolean;
  supportsReturnShipment: boolean;
  locationSyncStrategy: LocationSyncStrategy;
  locationPagination: LocationPagination;
  locationIdentity: LocationIdentityStrategy;
}

/** One provider location, normalized. Also carries the provider hierarchy ids
 *  needed to build a mapping row. */
export interface NormalizedProviderLocation {
  /** Stable provider id — the upsert key. */
  externalId: string;
  /** Parent provider id when the provider exposes one (Pathao zone id). */
  externalParentId?: string | null;
  level: ProviderLocationLevel;
  name: string;
  nameLocal?: string | null;
  cityExternalId?: string | null;
  zoneExternalId?: string | null;
  areaExternalId?: string | null;
  cityName?: string | null;
  zoneName?: string | null;
  areaName?: string | null;
  /** Provider-side code (e.g. RedX post code). */
  providerCode?: string | null;
  homeDeliveryAvailable?: boolean;
  pickupAvailable?: boolean;
  raw?: unknown;
}

/** Opaque, JSON-serializable resume marker. Each adapter defines its shape. */
export type SyncCheckpoint = Record<string, unknown>;

export interface LocationPage {
  items: NormalizedProviderLocation[];
  /** null means the traversal is complete. */
  nextCheckpoint: SyncCheckpoint | null;
}

export interface LocationFetchContext {
  courierProviderId: string;
  environment: ProviderEnvironment;
  checkpoint: SyncCheckpoint | null;
  signal?: AbortSignal;
}

/**
 * A read-only connectivity probe, used only by the admin "Test connection"
 * action. It must never create orders, bookings, pickups or any other
 * business data — the connection service records history, it never books.
 */
export interface ProviderConnectionProbe {
  /** Label for the read-only step, e.g. "city list". */
  readOnlyLabel: string;
  /** False when the provider has no separate sandbox host (Steadfast). */
  supportsSandbox: boolean;
  /**
   * Issue an access token with the saved credentials. Present only for
   * OAuth providers (Pathao); static-token providers reuse a saved token.
   * The token itself is never returned to the caller — only its lifetime.
   */
  issueToken?(
    courierProviderId: string,
    environment: ProviderEnvironment,
  ): Promise<{ expiresInSeconds: number | null }>;
  /** One guaranteed read-only call that proves the credential works. */
  readOnly(
    courierProviderId: string,
    environment: ProviderEnvironment,
  ): Promise<{ count: number | null }>;
}

export interface CourierProviderAdapter {
  /** Stable registry key; equals `CourierProviders.slug`. */
  readonly slug: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  /** Budget for ONE location page, overriding the engine default (30s).
   *  Providers whose sandbox answers in ~20s per call need more than the
   *  default even when an adapter performs a single request per page. */
  readonly pageTimeoutMs?: number;
  /** One read-only city request, used only to populate the sync city filter.
   *  Implemented by providers whose location list is keyed by city; absent
   *  for flat-list providers. Never creates provider-side data. */
  readonly listSyncCities?: (
    courierProviderId: string,
    environment: ProviderEnvironment,
  ) => Promise<Array<{ id: number; name: string }>>;
  /** Only called when capabilities.supportsLocationSync is true. */
  fetchLocationPage(ctx: LocationFetchContext): Promise<LocationPage>;
  /** Optional read-only connection checker for the admin credentials page. */
  readonly connection?: ProviderConnectionProbe;
}

// ---------------------------------------------------------------------------
// Typed failures. The runner decides retry by class, never by message text.
// ---------------------------------------------------------------------------

export class CapabilityNotSupportedError extends Error {
  readonly statusCode = 400;
  readonly code = "CAPABILITY_NOT_SUPPORTED";
  readonly slug: string;
  readonly capability: keyof ProviderCapabilities;
  constructor(slug: string, capability: keyof ProviderCapabilities) {
    super(`${slug} does not support ${capability}`);
    this.name = "CapabilityNotSupportedError";
    this.slug = slug;
    this.capability = capability;
  }
}

/** Retryable: the provider asked us to slow down. */
export class ProviderRateLimitError extends Error {
  readonly statusCode = 429;
  readonly code = "PROVIDER_RATE_LIMITED";
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = "ProviderRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** Retryable: transient network/5xx. */
export class ProviderTemporaryError extends Error {
  readonly statusCode = 502;
  readonly code = "PROVIDER_TEMPORARY";
  constructor(message: string) {
    super(message);
    this.name = "ProviderTemporaryError";
  }
}

/** Not retryable: credentials rejected. Never carries the credential itself. */
export class ProviderAuthError extends Error {
  readonly statusCode = 502;
  readonly code = "PROVIDER_AUTH_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "ProviderAuthError";
  }
}

/** Not retryable: the adapter's own input contract was violated. */
export class ProviderProtocolError extends Error {
  readonly statusCode = 502;
  readonly code = "PROVIDER_PROTOCOL_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ProviderProtocolError";
  }
}
