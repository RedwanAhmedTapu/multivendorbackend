// src/modules/try-on/providers/mock.adapter.ts
//
// Deterministic mock provider for development and admin testing. Behaviour is
// driven entirely by the provider row's mockConfig:
//   { delayMs?: number, failEvery?: number, failMessage?: string }
// failEvery=N fails every Nth render call on THIS adapter instance (the
// registry creates one instance per worker tick, so tests should construct
// MockAdapter directly for deterministic sequences).
//
// The "rendered" result is a generated webp placeholder — good enough to
// exercise the full reserve→render→confirm→presign pipeline without a real
// model. A real provider result would be a photo of the user wearing the
// garment; the mock cannot do that and does not pretend to.

import sharp from "sharp";
import type { ProviderJobRef, ProviderPoll, TryOnProviderAdapter, TryOnRenderRequest, DecryptedCreds, TryOnType } from "./adapter.ts";

export interface MockConfig {
  delayMs?: number;
  failEvery?: number;
  failMessage?: string;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

let sampleImage: Promise<Buffer> | null = null;
/** 640×800 webp placeholder with a simple garment silhouette. */
function sampleResultWebp(): Promise<Buffer> {
  if (!sampleImage) {
    sampleImage = sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800">
          <rect width="640" height="800" fill="#E2EAF1"/>
          <rect x="220" y="120" width="200" height="240" rx="60" fill="#9fb6c9"/>
          <path d="M270 380 h100 l30 300 h-160 z" fill="#1682D4"/>
          <text x="320" y="740" font-family="sans-serif" font-size="28" fill="#445" text-anchor="middle">MOCK TRY-ON RESULT</text>
        </svg>`
      )
    )
      .webp({ quality: 82 })
      .toBuffer();
  }
  return sampleImage;
}

export class MockAdapter implements TryOnProviderAdapter {
  readonly key = "mock";
  readonly kind = "MOCK" as const;
  private calls = 0;
  private cfg: MockConfig;

  constructor(cfg: MockConfig = {}) {
    this.cfg = cfg;
  }

  supports(_type: TryOnType): boolean {
    return true; // mock accepts every type so admin can test the pipeline
  }

  async render(_req: TryOnRenderRequest, _creds: DecryptedCreds | null, signal: AbortSignal): Promise<ProviderPoll> {
    const delay = Math.max(0, this.cfg.delayMs ?? 0);
    if (delay > 0) await sleep(delay, signal);
    this.calls += 1;
    const failEvery = Math.max(0, Math.floor(this.cfg.failEvery ?? 0));
    if (failEvery > 0 && this.calls % failEvery === 0) {
      return { status: "FAILED", error: this.cfg.failMessage ?? `mock failure #${this.calls}` };
    }
    const image = await sampleResultWebp();
    return { status: "SUCCEEDED", result: { imageBase64: image.toString("base64") } };
  }

  async poll(_job: ProviderJobRef, _creds: DecryptedCreds | null, _signal: AbortSignal): Promise<ProviderPoll> {
    // Mock completes synchronously inside render(); poll is unreachable in
    // practice but kept for interface completeness.
    return { status: "FAILED", error: "mock provider has no async jobs" };
  }
}
