// src/modules/courier/providers/registry.ts
//
// The single place that maps a provider slug to its adapter. Capabilities are
// read from the adapter, never from the `courier_providers` boolean columns
// (those are legacy display fields; they are known to be stale — every row has
// supportsWebhook=false although Pathao/RedX webhooks are live).

import type { CourierProviderAdapter, ProviderCapabilities } from "./adapter.types.ts";
import { createPathaoAdapter, type PathaoTransport } from "./pathao.adapter.ts";
import { createRedxAdapter, type RedxTransport } from "./redx.adapter.ts";
import { createSteadfastAdapter, type SteadfastTransport } from "./steadfast.adapter.ts";
import courierService from "../../../services/courier.service.ts";

export class AdapterRegistry {
  private readonly adapters = new Map<string, CourierProviderAdapter>();

  constructor(adapters: CourierProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  /** Registering the same slug again replaces the previous adapter. */
  register(adapter: CourierProviderAdapter): void {
    const slug = adapter.slug.toLowerCase();
    if (!slug) throw new Error("Courier adapter slug is required");
    this.adapters.set(slug, adapter);
  }

  get(slug: string | null | undefined): CourierProviderAdapter | null {
    if (!slug) return null;
    return this.adapters.get(slug.toLowerCase()) ?? null;
  }

  list(): CourierProviderAdapter[] {
    return [...this.adapters.values()];
  }

  capabilityMatrix(): Array<{ slug: string; displayName: string; capabilities: ProviderCapabilities }> {
    return this.list().map((a) => ({
      slug: a.slug,
      displayName: a.displayName,
      capabilities: a.capabilities,
    }));
  }
}

/** Real transports are courier.service.ts's public provider methods. */
export function createDefaultAdapterRegistry(deps?: {
  pathao?: PathaoTransport;
  redx?: RedxTransport;
  steadfast?: SteadfastTransport;
}): AdapterRegistry {
  return new AdapterRegistry([
    createPathaoAdapter(deps?.pathao ?? (courierService as unknown as PathaoTransport)),
    createRedxAdapter(deps?.redx ?? (courierService as unknown as RedxTransport)),
    createSteadfastAdapter(
      deps?.steadfast ?? (courierService as unknown as SteadfastTransport),
    ),
  ]);
}

export const defaultAdapterRegistry = createDefaultAdapterRegistry();
