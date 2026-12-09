// src/modules/try-on/jobs.ts
//
// TRY_ON_JOBS_ENABLED gate (design §3a). Deliberately SEPARATE from
// JOBS_ENABLED: enabling try-on renders/sweepers must never start payout,
// commission, courier or marketing jobs.
//
//   TRY_ON_JOBS_ENABLED=1    → interval runner (Redis-locked, single instance)
//   TRY_ON_JOBS_ENABLED=once → one sweep+render pass at boot, then nothing
//                              (daemon-less environments; reconcile-on-read
//                              still protects credits while jobs are off)
//   unset / other            → no try-on jobs at all

import { createJobRunner, type JobRunner } from "../../jobs/job-runner.ts";
import { createTryOnJobs, type RenderWorkerDeps } from "./render-worker.ts";

export async function startTryOnJobs(deps: RenderWorkerDeps): Promise<JobRunner | null> {
  const flag = process.env.TRY_ON_JOBS_ENABLED;
  if (flag !== "1" && flag !== "once") {
    if (flag) console.log(`[try-on] TRY_ON_JOBS_ENABLED="${flag}" not recognised (use 1 or once)`);
    return null;
  }
  const { default: redisClient } = await import("../../config/redis.ts");
  const runner = createJobRunner({ redis: redisClient as any });
  for (const job of createTryOnJobs(deps)) runner.register(job);
  if (flag === "once") {
    // Boot-time single pass: refunds expired holds, sweeps photos, drains
    // whatever renders are already queued. Idempotent by design.
    for (const name of runner.jobNames()) {
      try {
        await runner.runOnce(name);
      } catch (err) {
        console.error(`[try-on] boot job ${name} failed`, err);
      }
    }
    console.log("[try-on] TRY_ON_JOBS_ENABLED=once — single pass complete, no interval runner");
    return runner;
  }
  runner.start();
  console.log("[try-on] job runner started (TRY_ON_JOBS_ENABLED=1)");
  return runner;
}
