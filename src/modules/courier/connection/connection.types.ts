// src/modules/courier/connection/connection.types.ts
//
// Types for the admin "Test connection" feature: a three-step read-only probe
// (token → read-only call → host check) plus the append-only history table
// `courier_connection_checks`.
//
// Nothing in this feature creates orders, bookings or pickups, and no token,
// secret or raw provider body is ever stored or returned.

import type { ProviderEnvironment } from "../providers/adapter.types.ts";

export type ConnectionTrigger = "MANUAL_TEST" | "SYNC" | "BOOKING" | "QUOTE";

export type ConnectionStep = "TOKEN" | "READ_ONLY_CALL" | "HOST_CHECK";

export type ConnectionCategory =
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "NETWORK"
  | "BAD_URL"
  | "SERVER_ERROR"
  | "SHAPE_MISMATCH"
  | "NOT_CONFIGURED"
  | "OK";

export const CONNECTION_STEPS: ConnectionStep[] = ["TOKEN", "READ_ONLY_CALL", "HOST_CHECK"];

/** One step as reported to the UI. */
export interface ConnectionStepResult {
  step: ConnectionStep;
  ok: boolean;
  /**
   * Reported but not executed: a non-applicable token step (static-token
   * providers) or step 2 skipped because step 1 failed. Skipped steps are
   * never persisted, so history only holds real outcomes.
   */
  skipped: boolean;
  category: ConnectionCategory;
  httpStatus: number | null;
  latencyMs: number | null;
  hostCalled: string | null;
  message: string;
}

export interface TokenStatus {
  state: "issued" | "not_issued" | "not_applicable";
  /** ISO timestamp of the token's expiry, never the token itself. */
  expiresAt: string | null;
  reason: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  /** One-line summary for the result banner. */
  message: string;
  provider: {
    id: string;
    slug: string;
    name: string;
    displayName: string;
  };
  environment: ProviderEnvironment;
  credentialId: string | null;
  /** ISO timestamp shared by every row this test wrote. */
  checkedAt: string;
  /** False when the history table does not exist yet (migration unapplied). */
  historyRecorded: boolean;
  steps: ConnectionStepResult[];
  tokenStatus: TokenStatus;
}

export interface ConnectionCheckRow {
  id: string;
  courierProviderId: string;
  environment: string;
  credentialId: string | null;
  checkedAt: Date | string;
  trigger: string;
  step: string | null;
  ok: boolean;
  category: string;
  httpStatus: number | null;
  latencyMs: number | null;
  hostCalled: string | null;
  message: string;
  adminUserId: string | null;
}

export interface ConnectionCheckInput {
  courierProviderId: string;
  environment: ProviderEnvironment;
  credentialId: string | null;
  checkedAt: Date;
  trigger: ConnectionTrigger;
  step: ConnectionStep | null;
  ok: boolean;
  category: ConnectionCategory;
  httpStatus: number | null;
  latencyMs: number | null;
  hostCalled: string | null;
  message: string;
  adminUserId: string | null;
}

export class ConnectionProviderNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "COURIER_PROVIDER_NOT_FOUND";
  constructor(identifier: string) {
    super(`Courier provider "${identifier}" was not found`);
    this.name = "ConnectionProviderNotFoundError";
  }
}

export class ConnectionCredentialNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "COURIER_CREDENTIAL_NOT_FOUND";
  constructor(id: string) {
    super(`Courier credential ${id} was not found`);
    this.name = "ConnectionCredentialNotFoundError";
  }
}

export class ConnectionCredentialScopeError extends Error {
  readonly statusCode = 400;
  readonly code = "COURIER_CREDENTIAL_SCOPE";
  constructor(message: string) {
    super(message);
    this.name = "ConnectionCredentialScopeError";
  }
}

/** A PRODUCTION test must arrive with the UI's confirmation flag. */
export class ConnectionProductionConfirmError extends Error {
  readonly statusCode = 400;
  readonly code = "PRODUCTION_CONFIRMATION_REQUIRED";
  constructor() {
    super('A PRODUCTION connection test requires confirmProduction: true');
    this.name = "ConnectionProductionConfirmError";
  }
}
