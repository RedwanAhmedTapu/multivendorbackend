// src/modules/courier/sandbox-allowlist.ts
//
// The single, non-configurable list of hosts a SANDBOX operation may call.
// Shared by the sync engine and the connection checker so a mis-set base URL
// (or a client-supplied environment) can never send sandbox traffic at a
// production endpoint.

export const SANDBOX_HOST_ALLOWLIST = new Set([
  "courier-api-sandbox.pathao.com",
  "sandbox.redx.com.bd",
]);

export function endpointHost(url: unknown): string {
  try {
    return new URL(String(url ?? "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isSandboxHost(url: unknown): boolean {
  return SANDBOX_HOST_ALLOWLIST.has(endpointHost(url));
}
