// tests/courier-rate-limit.test.ts
//
// Provider-wise rate limiting — no network, no database.
//
//   · minimum gap between request starts
//   · rolling per-minute cap
//   · maxConcurrent (default 1)
//   · BOOKING/PICKUP jump ahead of QUOTE > TEST > SYNC
//   · 429 → cooldown until Retry-After and a doubled minimum gap
//   · only one running sync per (provider, environment)
//   · sync and connection-test calls share one queue per (provider, environment)
//
//   npx tsx --test tests/courier-rate-limit.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProviderRateLimiter,
  type LimiterClock,
} from "../src/modules/courier/rate-limit/rate-limit.limiter.ts";
import { PRIORITY_RANK } from "../src/modules/courier/rate-limit/rate-limit.types.ts";
import {
  DEFAULT_RATE_LIMIT_SETTINGS,
  isTestHarness,
  providerLimiter,
  resetRateLimitStateForTests,
  runProviderCall,
  setRateLimitSettingsReaderForTests,
  withProviderPriority,
} from "../src/modules/courier/rate-limit/rate-limit.service.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import { runSync } from "../src/modules/courier/sync/sync-runner.ts";
import { SyncConflictError } from "../src/modules/courier/sync/sync.types.ts";
import { ProviderRateLimitError } from "../src/modules/courier/providers/adapter.types.ts";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import {
  createFakeSyncDb,
  location,
  makeProvider,
} from "./helpers/courier-sync-fake-db.ts";

const settle = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const tick = (ms = 10) => new Promise<void>((r) => setTimeout(r, ms));

/** Deterministic clock: timers fire only when advance() crosses them. */
class FakeClock implements LimiterClock {
  private current = 1_000_000;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now() {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.current + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown) {
    this.timers.delete(Number(handle));
  }

  async advance(ms: number) {
    const target = this.current + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue;
        if (!next || timer.at < next.at || (timer.at === next.at && id < next.id)) {
          next = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.current = Math.max(this.current, next.at);
      next.fn();
      await settle();
    }
    this.current = target;
    await settle();
  }
}

const makeLimiter = (
  clock: FakeClock,
  settings: { maxRequestsPerMinute: number; minGapMs: number; maxConcurrent: number },
) => new ProviderRateLimiter({ clock, defaults: settings });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

// ── 1. minimum gap ─────────────────────────────────────────────────────────

test("minimum gap is respected between request starts", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 100,
    minGapMs: 1_000,
    maxConcurrent: 1,
  });
  const starts: number[] = [];
  const call = () =>
    limiter.run("p1:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
      starts.push(clock.now());
    });

  const all = [call(), call(), call()];
  await settle();
  assert.equal(starts.length, 1, "only the first call starts immediately");

  await clock.advance(999);
  assert.equal(starts.length, 1, "999 ms is below the gap");

  await clock.advance(1);
  assert.equal(starts.length, 2, "the second call starts at the 1000 ms boundary");

  await clock.advance(1_000);
  assert.equal(starts.length, 3);
  await Promise.all(all);

  assert.deepEqual(starts, [1_000_000, 1_001_000, 1_002_000]);
});

// ── 2. rolling per-minute cap ──────────────────────────────────────────────

test("the per-minute cap holds even with concurrency to spare", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 2,
    minGapMs: 0,
    maxConcurrent: 3,
  });
  const starts: number[] = [];
  const call = () =>
    limiter.run("p1:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
      starts.push(clock.now());
    });

  const all = [call(), call(), call()];
  await settle();
  assert.equal(starts.length, 2, "only two starts fit in the window");

  await clock.advance(59_999);
  assert.equal(starts.length, 2, "still inside the 60 s window");

  await clock.advance(2);
  assert.equal(starts.length, 3, "the third start waits for the window to slide");
  await Promise.all(all);
});

// ── 3. maxConcurrent ───────────────────────────────────────────────────────

test("maxConcurrent 1 keeps the second call queued until the first settles", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 100,
    minGapMs: 0,
    maxConcurrent: 1,
  });
  const gate = deferred();
  const started: string[] = [];

  const first = limiter.run("p1:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
    started.push("first");
    await gate.promise;
  });
  const second = limiter.run("p1:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
    started.push("second");
  });

  await settle();
  assert.deepEqual(started, ["first"]);
  assert.equal(limiter.snapshot("p1:SANDBOX").inFlight, 1);
  assert.equal(limiter.snapshot("p1:SANDBOX").queued, 1);

  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(started, ["first", "second"]);
});

// ── 4. priority ────────────────────────────────────────────────────────────

test("BOOKING jumps ahead of queued QUOTE, TEST and SYNC work", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 100,
    minGapMs: 0,
    maxConcurrent: 1,
  });
  const gate = deferred();
  const order: string[] = [];

  // Occupies the only slot and is already running — it cannot be pre-empted.
  const running = limiter.run("p1:SANDBOX", PRIORITY_RANK.SYNC, async () => {
    order.push("running");
    await gate.promise;
  });

  const enqueue = (label: string, rank: number) =>
    limiter.run("p1:SANDBOX", rank, async () => {
      order.push(label);
    });

  const sync = enqueue("sync", PRIORITY_RANK.SYNC);
  const testCall = enqueue("test", PRIORITY_RANK.TEST);
  const quote = enqueue("quote", PRIORITY_RANK.QUOTE);
  const booking = enqueue("booking", PRIORITY_RANK.BOOKING);
  const pickup = enqueue("pickup", PRIORITY_RANK.PICKUP);

  await settle();
  assert.deepEqual(order, ["running"]);

  gate.resolve();
  await Promise.all([running, sync, testCall, quote, booking, pickup]);

  assert.deepEqual(order, ["running", "booking", "pickup", "quote", "test", "sync"]);
});

// ── 5. 429 handling ────────────────────────────────────────────────────────

test("a 429 enters a Retry-After cooldown and doubles the minimum gap", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 100,
    minGapMs: 1_000,
    maxConcurrent: 1,
  });

  const limited = limiter.run("p1:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
    throw new ProviderRateLimitError("too many requests", 5_000);
  });
  await assert.rejects(limited);

  const afterLimit = limiter.snapshot("p1:SANDBOX");
  assert.equal(afterLimit.cooldownMsRemaining, 5_000);
  assert.equal(afterLimit.gapMultiplier, 2);
  assert.equal(afterLimit.effectiveMinGapMs, 2_000);

  const starts: number[] = [];
  const next = limiter.run("p1:SANDBOX", PRIORITY_RANK.BOOKING, async () => {
    starts.push(clock.now());
  });

  await settle();
  assert.deepEqual(starts, [], "nothing starts during the cooldown");

  await clock.advance(4_999);
  assert.deepEqual(starts, []);

  await clock.advance(1);
  assert.deepEqual(starts, [1_005_000], "the booking starts when the cooldown ends");
  await next;

  // The doubled gap outlives the cooldown by the recovery window.
  await clock.advance(5 * 60_000);
  assert.equal(limiter.snapshot("p1:SANDBOX").gapMultiplier, 1, "gap recovered");
});

test("Retry-After is read from the response header as well", async () => {
  const clock = new FakeClock();
  const limiter = makeLimiter(clock, {
    maxRequestsPerMinute: 100,
    minGapMs: 0,
    maxConcurrent: 1,
  });

  const limited = limiter.run("p2:SANDBOX", PRIORITY_RANK.QUOTE, async () => {
    // axios-shaped 429: no typed error, only a status + header.
    throw { response: { status: 429, headers: { "retry-after": "7" } } };
  });
  await assert.rejects(limited as Promise<unknown>);

  const snapshot = limiter.snapshot("p2:SANDBOX");
  assert.equal(snapshot.cooldownMsRemaining, 7_000);
  assert.equal(snapshot.gapMultiplier, 2);
});

// ── 6. one running sync per (provider, environment) ───────────────────────

const caps = {
  supportsLocationSync: true,
  supportsStoreSync: true,
  supportsLiveQuote: true,
  supportsPricingRules: true,
  supportsBooking: true,
  supportsTracking: true,
  supportsWebhook: true,
  supportsCancellation: false,
  supportsReturnShipment: false,
  locationSyncStrategy: "FULL_ONLY",
  locationPagination: "PAGE",
  locationIdentity: "STABLE_PROVIDER_ID",
};

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await tick(5);
  }
}

test("a second sync for the same provider and environment is refused", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });

  const gate = deferred();
  let firstPage = true;
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      if (firstPage) {
        firstPage = false;
        await gate.promise;
      }
      return { items: [location("c1")], nextCheckpoint: null };
    },
  };

  const service = createSyncService({
    db,
    registry: new AdapterRegistry([adapter]),
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: true,
  });

  const first = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  await waitFor(() => state.runs.some((r: any) => r.status === "RUNNING"));

  await assert.rejects(
    () => service.startSync({ provider: provider.id, environment: "SANDBOX" }),
    (err: unknown) => {
      assert.ok(err instanceof SyncConflictError);
      assert.equal(err.runId, first.id);
      assert.match(err.message, /already running in SANDBOX/);
      return true;
    },
  );

  gate.resolve();
  await waitFor(() => state.runs[0].status === "COMPLETED");
});

// ── 7. shared queue across sync and connection test ───────────────────────

test("sync and connection-test calls share one queue per provider and environment", async () => {
  resetRateLimitStateForTests();
  setRateLimitSettingsReaderForTests(async () => ({
    value: JSON.stringify({ maxRequestsPerMinute: 100, minGapMs: 0, maxConcurrent: 1 }),
  }));

  try {
    const gate = deferred();
    const order: string[] = [];

    const syncCall = withProviderPriority("SYNC", () =>
      runProviderCall({ providerId: "shared", environment: "SANDBOX", label: "sync page" }, async () => {
        order.push("sync");
        await gate.promise;
      }),
    );
    await tick();

    const testCall = withProviderPriority("TEST", () =>
      runProviderCall(
        { providerId: "shared", environment: "SANDBOX", label: "connection test" },
        async () => {
          order.push("test");
        },
      ),
    );
    await tick();

    // Same key ⇒ the test probe waits for the running sync's slot.
    assert.deepEqual(order, ["sync"]);

    gate.resolve();
    await Promise.all([syncCall, testCall]);
    assert.deepEqual(order, ["sync", "test"]);
  } finally {
    setRateLimitSettingsReaderForTests(null);
    resetRateLimitStateForTests();
  }
});

// ── 8. the run row surfaces the wait ─────────────────────────────────────

test("a rate-limited page is surfaced on the run and cleared on commit", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const run = await db.courierSyncRun.create({
    data: {
      courierProviderId: provider.id,
      syncType: "LOCATIONS",
      status: "RUNNING",
      environment: "SANDBOX",
      startedAt: new Date(),
      resumable: true,
    },
  });

  let attempt = 0;
  const adapter = {
    slug: "pathao",
    displayName: "Pathao",
    capabilities: caps,
    async fetchLocationPage() {
      attempt += 1;
      if (attempt === 1) throw new ProviderRateLimitError("slow down", 1_500);
      return { items: [location("c1")], nextCheckpoint: null };
    },
  };

  const notices: Date[] = [];
  const result = await runSync({
    db,
    adapter,
    run,
    now: () => new Date("2026-11-21T10:00:00.000Z"),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    onRateLimit: ({ resumeAt }) => {
      notices.push(resumeAt);
    },
  });

  assert.equal(result.status, "COMPLETED");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].toISOString(), "2026-11-21T10:00:01.500Z");
  // A committed page clears the transient notice.
  assert.equal(state.runs[0].lastError, null);
});

// ── 9. production builds never use the harness shortcuts ──────────────────

test("the harness shortcuts are disabled when NODE_ENV=production", async () => {
  resetRateLimitStateForTests();
  // A reader keeps this test DB-free; production would use the real read.
  setRateLimitSettingsReaderForTests(async () => null);
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  };
  try {
    process.env.NODE_TEST_CONTEXT = "child-v8";
    process.env.NODE_ENV = "development";
    assert.equal(isTestHarness(), true, "a development process uses the harness");

    process.env.NODE_ENV = "production";
    assert.equal(isTestHarness(), false, "a production build must not");

    await runProviderCall({ providerId: "guard", environment: "SANDBOX" }, async () => {});
    // The placeholder limits apply; the harness limits (600/0/10) must not.
    assert.deepEqual(providerLimiter.settingsOf("guard:SANDBOX"), DEFAULT_RATE_LIMIT_SETTINGS);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setRateLimitSettingsReaderForTests(null);
    resetRateLimitStateForTests();
  }
});
