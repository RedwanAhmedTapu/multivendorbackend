// src/modules/try-on/providers/registry.ts
//
// Resolves a TryOnProvider row (+ its active credential for the current
// environment) into an adapter instance. Credentials are decrypted here —
// the only place ciphertext is touched — via the shared AES-256-GCM cipher.
// HTTP_API / SELF_HOSTED kinds return a stub that fails loudly until their
// phase lands; the interface is already final.

import { prisma } from "../../../config/prisma.ts";
import { decryptSecret } from "../../../lib/courier/credential-cipher.ts";
import type { DecryptedCreds, TryOnProviderAdapter, TryOnType } from "./adapter.ts";
import { MockAdapter, type MockConfig } from "./mock.adapter.ts";

interface ProviderRow {
  id: string;
  key: string;
  name: string;
  kind: string;
  supportedTypes: unknown;
  isActive: boolean;
  fallbackProviderId: string | null;
  timeoutMs: number;
  mockConfig: unknown;
}

export interface ResolvedProvider {
  row: ProviderRow;
  adapter: TryOnProviderAdapter;
  creds: DecryptedCreds | null;
  nextFallbackId: string | null;
}

class UnimplementedAdapter implements TryOnProviderAdapter {
  readonly key: string;
  readonly kind: "HTTP_API" | "SELF_HOSTED";
  constructor(key: string, kind: "HTTP_API" | "SELF_HOSTED") {
    this.key = key;
    this.kind = kind;
  }
  supports(_type: TryOnType): boolean {
    return false;
  }
  async render(): Promise<never> {
    throw new Error(`try-on provider kind ${this.kind} is not implemented yet`);
  }
  async poll(): Promise<never> {
    throw new Error(`try-on provider kind ${this.kind} is not implemented yet`);
  }
}

function decryptCreds(row: { apiKey: string | null; apiSecret: string | null; headerName: string | null; isActive: boolean } | null): DecryptedCreds | null {
  if (!row || !row.isActive) return null;
  const out: DecryptedCreds = {};
  try {
    if (row.apiKey) out.apiKey = decryptSecret(row.apiKey);
    if (row.apiSecret) out.apiSecret = decryptSecret(row.apiSecret);
    if (row.headerName) out.headerName = row.headerName;
  } catch (err) {
    console.error("[try-on] credential decrypt failed:", (err as Error).message);
    return null;
  }
  return out;
}

async function loadProvider(providerId: string, db: any = prisma): Promise<ResolvedProvider | null> {
  const found = (await db.tryOnProvider.findUnique({
    where: { id: providerId },
    include: { credentials: { where: { isActive: true }, take: 1 } },
  })) as (ProviderRow & { credentials?: any[]; fallbackProviderId?: string | null }) | null;
  if (!found || !found.isActive) return null;
  const { credentials, ...provider } = found;
  const creds = decryptCreds(credentials?.[0] ?? null);
  let adapter: TryOnProviderAdapter;
  if (provider.kind === "MOCK") {
    adapter = new MockAdapter((provider.mockConfig ?? {}) as MockConfig);
  } else if (provider.kind === "HTTP_API" || provider.kind === "SELF_HOSTED") {
    adapter = new UnimplementedAdapter(provider.key, provider.kind);
  } else {
    return null;
  }
  return { row: provider as ProviderRow, adapter, creds, nextFallbackId: provider.fallbackProviderId ?? null };
}

/**
 * Resolve the provider for a reservation: category-configured provider first,
 * then its fallback chain (provider.fallbackProviderId), then the category's
 * fallbackProviderId. Returns null when nothing usable is configured.
 */
export async function resolveTryOnProvider(
  opts: { providerId?: string | null; fallbackProviderId?: string | null },
  db: any = prisma
): Promise<ResolvedProvider | null> {
  const seen = new Set<string>();
  const candidates: (string | null | undefined)[] = [opts.providerId, opts.fallbackProviderId];
  for (let cursor = 0; cursor < candidates.length; cursor++) {
    const id = candidates[cursor];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const resolved = await loadProvider(id, db);
    if (resolved) {
      // Follow provider-level fallback chains lazily: callers that want the
      // fallback on render failure re-invoke resolveTryOnProvider with the
      // next id. Returning the head of the chain keeps this function simple.
      return resolved;
    }
    const row = await db.tryOnProvider.findUnique({ where: { id }, select: { fallbackProviderId: true } });
    if (row?.fallbackProviderId) candidates.push(row.fallbackProviderId);
  }
  return null;
}
