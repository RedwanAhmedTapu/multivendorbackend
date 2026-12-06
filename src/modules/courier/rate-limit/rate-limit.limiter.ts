// src/modules/courier/rate-limit/rate-limit.limiter.ts
//
// In-memory, per-(provider, environment) request limiter shared by every
// courier call path.
//
// Guarantees:
//   · one rolling 60 s window cap on request STARTS
//   · a minimum gap between starts (doubled on 429, restored after a window)
//   · at most `maxConcurrent` requests in flight
//   · a priority queue: BOOKING/PICKUP jump the queue ahead of QUOTE, TEST
//     and SYNC, so a running sync never takes the next slot from an order
//   · 429 → cooldown until Retry-After (≥1 s, capped at 15 min)
//
// LIMITATION (documented in the report): counters live in this process. With
// more than one backend instance each instance enforces its own quota, so the
// provider sees up to N× the configured rate. A DB-backed counter table would
// be needed for true cross-instance enforcement; Redis is deliberately not
// used.
//
// The clock/timer are injectable so tests can drive time deterministically
// (no real waiting, no network).

import type { ProviderRateLimitSettings, ProviderRateLimitSnapshot } from "./rate-limit.types.ts";

const WINDOW_MS = 60_000;
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
/** Doubled gaps stay in force for this long after the cooldown ends. */
const GAP_RECOVERY_MS = 5 * 60_000;
const MAX_GAP_MULTIPLIER = 8;

export interface LimiterClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: LimiterClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    // Never keep the process alive just because a limiter timer is pending.
    (handle as any)?.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as any),
};

interface Waiter {
  rank: number;
  seq: number;
  resolve: () => void;
}

interface KeyState {
  settings: ProviderRateLimitSettings;
  inFlight: number;
  /** Start timestamps inside the current rolling window. */
  starts: number[];
  lastStartAt: number | null;
  cooldownUntil: number;
  gapMultiplier: number;
  gapBoostUntil: number;
  waiters: Waiter[];
  timer: unknown;
  timerAt: number | null;
}

export const limiterKey = (providerId: string, environment: string): string =>
  `${providerId}:${environment.toUpperCase()}`;

/** Retry-After may be seconds or an HTTP date. */
function retryAfterFromHeader(value: unknown): number | null {
  if (value == null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(String(value));
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return null;
}

/** A provider rejection that means "stop calling me for a while". */
export function detectRateLimit(err: any): { limited: boolean; retryAfterMs: number | null } {
  if (!err) return { limited: false, retryAfterMs: null };
  const status = Number(err?.statusCode ?? err?.response?.status ?? err?.status);
  const message = String(err?.message ?? "");
  const limited =
    err?.code === "PROVIDER_RATE_LIMITED" ||
    status === 429 ||
    /rate.?limit|too many requests/i.test(message);
  if (!limited) return { limited: false, retryAfterMs: null };
  const explicit = Number(err?.retryAfterMs);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return { limited: true, retryAfterMs: explicit };
  }
  return {
    limited: true,
    retryAfterMs: retryAfterFromHeader(err?.response?.headers?.["retry-after"]),
  };
}

export class ProviderRateLimiter {
  private readonly clock: LimiterClock;
  private readonly defaults: ProviderRateLimitSettings;
  private readonly keys = new Map<string, KeyState>();
  private seq = 0;

  constructor(options: { clock?: LimiterClock; defaults?: ProviderRateLimitSettings } = {}) {
    this.clock = options.clock ?? systemClock;
    this.defaults = options.defaults ?? {
      maxRequestsPerMinute: 20,
      minGapMs: 1_000,
      maxConcurrent: 1,
    };
  }

  /** Applies settings immediately (admin edit or cache refresh). */
  configure(key: string, settings: ProviderRateLimitSettings): void {
    const state = this.stateFor(key);
    state.settings = { ...settings };
    this.pump(key);
  }

  settingsOf(key: string): ProviderRateLimitSettings {
    return { ...this.stateFor(key).settings };
  }

  /** Runs `fn` once a slot is available. The slot is held until `fn` settles. */
  async run<T>(key: string, priorityRank: number, fn: () => Promise<T>): Promise<T> {
    await this.acquire(key, priorityRank);
    try {
      const result = await fn();
      this.onSettled(key, null);
      return result;
    } catch (err) {
      this.onSettled(key, err);
      throw err;
    } finally {
      this.release(key);
    }
  }

  /** Applies a 429 cooldown without running a call (used by tests/admin). */
  noteRateLimited(key: string, retryAfterMs: number | null): void {
    const state = this.stateFor(key);
    const now = this.clock.now();
    const waitMs = Math.min(
      Math.max(retryAfterMs ?? MIN_COOLDOWN_MS, MIN_COOLDOWN_MS),
      MAX_COOLDOWN_MS,
    );
    state.cooldownUntil = Math.max(state.cooldownUntil, now + waitMs);
    state.gapMultiplier = Math.min(state.gapMultiplier * 2, MAX_GAP_MULTIPLIER);
    state.gapBoostUntil = state.cooldownUntil + GAP_RECOVERY_MS;
    this.pump(key);
  }

  snapshot(key: string): ProviderRateLimitSnapshot {
    const state = this.stateFor(key);
    const now = this.clock.now();
    this.pruneStarts(state, now);
    this.expireGapBoost(state, now);
    const cooldownMsRemaining = Math.max(0, state.cooldownUntil - now);
    return {
      ...state.settings,
      requestsLastMinute: state.starts.length,
      inFlight: state.inFlight,
      queued: state.waiters.length,
      effectiveMinGapMs: state.settings.minGapMs * state.gapMultiplier,
      gapMultiplier: state.gapMultiplier,
      cooldownUntil:
        cooldownMsRemaining > 0 ? new Date(state.cooldownUntil).toISOString() : null,
      cooldownMsRemaining,
    };
  }

  /** Test helper: drop all queue/counter state. */
  reset(): void {
    for (const state of this.keys.values()) {
      if (state.timer !== null) this.clock.clearTimeout(state.timer);
    }
    this.keys.clear();
    this.seq = 0;
  }

  // ── internals ────────────────────────────────────────────────────────────

  private stateFor(key: string): KeyState {
    let state = this.keys.get(key);
    if (!state) {
      state = {
        settings: { ...this.defaults },
        inFlight: 0,
        starts: [],
        lastStartAt: null,
        cooldownUntil: 0,
        gapMultiplier: 1,
        gapBoostUntil: 0,
        waiters: [],
        timer: null,
        timerAt: null,
      };
      this.keys.set(key, state);
    }
    return state;
  }

  private acquire(key: string, priorityRank: number): Promise<void> {
    const state = this.stateFor(key);
    return new Promise<void>((resolve) => {
      state.waiters.push({ rank: priorityRank, seq: ++this.seq, resolve });
      this.pump(key);
    });
  }

  private release(key: string): void {
    const state = this.stateFor(key);
    state.inFlight = Math.max(0, state.inFlight - 1);
    this.pump(key);
  }

  private onSettled(key: string, err: unknown): void {
    const limited = detectRateLimit(err);
    if (limited.limited) {
      this.noteRateLimited(key, limited.retryAfterMs);
    }
  }

  private pruneStarts(state: KeyState, now: number): void {
    const floor = now - WINDOW_MS;
    while (state.starts.length && state.starts[0] <= floor) state.starts.shift();
  }

  private expireGapBoost(state: KeyState, now: number): void {
    if (state.gapMultiplier > 1 && now >= state.gapBoostUntil) {
      state.gapMultiplier = 1;
    }
  }

  private schedule(key: string, state: KeyState, waitMs: number): void {
    const now = this.clock.now();
    const at = now + Math.max(0, waitMs);
    if (state.timer !== null && state.timerAt !== null && state.timerAt <= at) return;
    if (state.timer !== null) this.clock.clearTimeout(state.timer);
    state.timerAt = at;
    state.timer = this.clock.setTimeout(() => {
      state.timer = null;
      state.timerAt = null;
      this.pump(key);
    }, Math.max(0, waitMs));
  }

  private pump(key: string): void {
    const state = this.stateFor(key);
    let now = this.clock.now();

    if (state.timer !== null && state.timerAt !== null) {
      if (state.timerAt > now) {
        // A timer is pending; only a NEW, earlier deadline can change anything.
        return;
      }
      this.clock.clearTimeout(state.timer);
      state.timer = null;
      state.timerAt = null;
      now = this.clock.now();
    }

    while (state.waiters.length > 0 && state.inFlight < state.settings.maxConcurrent) {
      this.pruneStarts(state, now);
      this.expireGapBoost(state, now);

      if (now < state.cooldownUntil) {
        this.schedule(key, state, state.cooldownUntil - now);
        return;
      }

      const gap = state.settings.minGapMs * state.gapMultiplier;
      if (state.lastStartAt !== null && gap > 0) {
        const gapWait = state.lastStartAt + gap - now;
        if (gapWait > 0) {
          this.schedule(key, state, gapWait);
          return;
        }
      }

      if (state.starts.length >= state.settings.maxRequestsPerMinute) {
        const freeAt = state.starts[0] + WINDOW_MS + 1;
        this.schedule(key, state, freeAt - now);
        return;
      }

      state.waiters.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
      const waiter = state.waiters.shift()!;
      state.inFlight += 1;
      state.starts.push(now);
      state.lastStartAt = now;
      waiter.resolve();
    }
  }
}
