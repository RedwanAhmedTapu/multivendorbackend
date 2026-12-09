// src/modules/try-on/providers/adapter.ts
//
// Provider adapter interface (design §4). One adapter per TryOnProvider row;
// credentials are decrypted by the registry and passed in — adapters never
// touch ciphertext or the DB.

export type TryOnType = "APPAREL" | "BEAUTY" | "SURFACE";

export interface TryOnRenderRequest {
  reservationId: string;
  type: TryOnType;
  productAsset: { r2Key: string; url: string; meta?: Record<string, unknown> };
  userPhoto: { r2Key: string; url: string };
  params: Record<string, unknown>;
}

export interface ProviderJobRef {
  jobId: string;
  raw?: unknown;
}

export type ProviderPoll =
  | { status: "PENDING" | "RUNNING" }
  | { status: "SUCCEEDED"; result: { imageUrl?: string; imageBase64?: string; imageKey?: string } }
  | { status: "FAILED"; error: string };

export interface DecryptedCreds {
  apiKey?: string | null;
  apiSecret?: string | null;
  headerName?: string | null;
  bearerToken?: string | null;
}

export interface TryOnProviderAdapter {
  readonly key: string;
  readonly kind: "MOCK" | "HTTP_API" | "SELF_HOSTED";
  supports(type: TryOnType): boolean;
  /** Kick off (or complete, for sync/mock providers) a render. */
  render(req: TryOnRenderRequest, creds: DecryptedCreds | null, signal: AbortSignal): Promise<ProviderJobRef | ProviderPoll>;
  /** Poll an async job; MOCK returns final state immediately. */
  poll(job: ProviderJobRef, creds: DecryptedCreds | null, signal: AbortSignal): Promise<ProviderPoll>;
  estimateCostUsd?(req: TryOnRenderRequest): number | null;
}
