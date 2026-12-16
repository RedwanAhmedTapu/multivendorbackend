// src/modules/courier/rate-limit/rate-limit.types.ts
//
// Provider call priorities and the shared limiter contract.
//
// Priorities are the ONLY ordering the queue understands:
//   BOOKING = PICKUP (customer-facing, must never queue behind bulk work)
//   < QUOTE (checkout / price-plan)
//   < TEST (admin connection probe)
//   < SYNC (bulk catalogue fetch — always last)
//
// The limiter is per (provider, environment) — sandbox and production
// credentials have independent quotas at every courier we integrate.

import type { ProviderEnvironment } from "../providers/adapter.types.ts";

export type ProviderCallPriority = "BOOKING" | "PICKUP" | "QUOTE" | "TEST" | "SYNC";

/** Lower rank is served first. BOOKING and PICKUP are deliberately tied. */
export const PRIORITY_RANK: Record<ProviderCallPriority, number> = {
  BOOKING: 0,
  PICKUP: 0,
  QUOTE: 1,
  TEST: 2,
  SYNC: 3,
};

export interface ProviderRateLimitSettings {
  /** Requests allowed to START inside any rolling 60 s window. */
  maxRequestsPerMinute: number;
  /** Minimum spacing between two request starts (base value). */
  minGapMs: number;
  /** Provider requests that may be in flight at the same time. */
  maxConcurrent: number;
}

export interface ProviderRateLimitSnapshot {
  maxRequestsPerMinute: number;
  minGapMs: number;
  maxConcurrent: number;
  /** Starts inside the last 60 s (in this process). */
  requestsLastMinute: number;
  inFlight: number;
  queued: number;
  /** Current min gap after 429 back-off (minGapMs × gapMultiplier). */
  effectiveMinGapMs: number;
  gapMultiplier: number;
  /** ISO timestamp while a 429 cooldown is active, else null. */
  cooldownUntil: string | null;
  cooldownMsRemaining: number;
}

export interface ProviderRateLimitView extends ProviderRateLimitSnapshot {
  providerId: string;
  slug: string;
  displayName: string;
  logo?: string | null;
  environment: ProviderEnvironment;
  /** True when the row is the placeholder default, not a documented limit. */
  usingDefaults: boolean;
}

/** Client-supplied limiter settings are malformed. */
export class RateLimitSettingsError extends Error {
  readonly statusCode = 400;
  readonly code = "RATE_LIMIT_SETTINGS_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "RateLimitSettingsError";
  }
}

export class RateLimitProviderNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "COURIER_PROVIDER_NOT_FOUND";
  constructor(identifier: string) {
    super(`Courier provider "${identifier}" was not found`);
    this.name = "RateLimitProviderNotFoundError";
  }
}
