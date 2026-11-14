// src/modules/vendor-performance/performance.lock.ts
//
// Phase 3.5: the manual admin run takes the SAME Redis lock as the nightly
// snapshot job ("jobs:lock:vendor-performance:snapshot"), so a manual run and
// a scheduled tick can never overlap. Acquire fails closed — no lock, no run.

import { randomUUID } from "node:crypto";
import type { LockRedis } from "../../jobs/job-runner.ts";

export const SNAPSHOT_JOB_NAME = "vendor-performance:snapshot";
const LOCK_PREFIX = "jobs:lock:";
const LOCK_TTL_MS = 10 * 60 * 1000;
const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export interface SnapshotLockHandle {
  release(): Promise<void>;
}

/** Returns null when the job (or another manual run) already holds the lock. */
export async function acquireSnapshotLock(): Promise<SnapshotLockHandle | null> {
  let client: LockRedis;
  try {
    const { default: redisClient } = await import("../../config/redis.ts");
    client = redisClient as unknown as LockRedis;
  } catch {
    throw Object.assign(new Error("Snapshot lock unavailable (Redis is not configured)"), {
      statusCode: 503,
    });
  }

  const key = LOCK_PREFIX + SNAPSHOT_JOB_NAME;
  const token = randomUUID();
  let acquired: string | null;
  try {
    acquired = await client.set(key, token, { NX: true, PX: LOCK_TTL_MS });
  } catch {
    throw Object.assign(new Error("Snapshot lock unavailable"), { statusCode: 503 });
  }
  if (acquired !== "OK") return null;

  return {
    release: async () => {
      try {
        await client.eval(RELEASE_SCRIPT, { keys: [key], arguments: [token] });
      } catch {
        // The lock expires on its own; a failed release must not fail the run.
      }
    },
  };
}
