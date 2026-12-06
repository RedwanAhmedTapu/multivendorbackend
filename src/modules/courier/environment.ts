// src/modules/courier/environment.ts
//
// The courier admin environment is chosen only in the UI (shared SANDBOX |
// PRODUCTION switch). Every sync/mapping/credential request must carry it
// explicitly; the server never defaults a missing environment to one of them.

export type CourierEnvironment = "SANDBOX" | "PRODUCTION";

export class EnvironmentRequiredError extends Error {
  readonly statusCode = 400;
  readonly code = "ENVIRONMENT_REQUIRED";
  constructor() {
    super('environment is required: send "SANDBOX" or "PRODUCTION" explicitly');
    this.name = "EnvironmentRequiredError";
  }
}

export class EnvironmentMismatchError extends Error {
  readonly statusCode = 409;
  readonly code = "ENVIRONMENT_MISMATCH";
  constructor(expected: string, received: string) {
    super(`This record belongs to ${expected}, not ${received}`);
    this.name = "EnvironmentMismatchError";
  }
}

export function isCourierEnvironment(value: unknown): value is CourierEnvironment {
  const normalized = String(value ?? "").trim().toUpperCase();
  return normalized === "SANDBOX" || normalized === "PRODUCTION";
}

/** Returns the requested environment or throws; never guesses. */
export function requireEnvironment(value: unknown): CourierEnvironment {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (normalized === "SANDBOX" || normalized === "PRODUCTION") {
    return normalized;
  }
  throw new EnvironmentRequiredError();
}
