// src/modules/vendor-performance/performance.jobs.ts
//
// Phase 2 jobs. Both run once a day behind the job runner's Redis lock and are
// idempotent: the snapshot upserts (vendorId, day), the KYC sweep guards each
// reminder with the vendor_kyc_notices unique key.

import type { JobDefinition } from "../../jobs/job-runner.ts";
import { kycSweepService } from "./kyc.service.ts";
import { snapshotService } from "./snapshot.service.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 10 * 60 * 1000;

export function vendorPerformanceJobs(): JobDefinition[] {
  return [
    {
      name: "vendor-performance:snapshot",
      intervalMs: DAY_MS,
      lockTtlMs: LOCK_TTL_MS,
      run: async ({ now }) => {
        await snapshotService.run(now);
      },
    },
    {
      name: "vendor-performance:kyc-sweep",
      intervalMs: DAY_MS,
      lockTtlMs: LOCK_TTL_MS,
      run: async ({ now }) => {
        await kycSweepService.run(now);
      },
    },
  ];
}
