// src/modules/ads/ads.jobs.ts
// Ad lifecycle automation on the shared job-runner:
//   ad:lifecycle (5 min) — expire ended ads, activate paid fixed-duration ads,
//   pause CPC campaigns with insufficient wallet balance, reset daily spend.

import type { JobDefinition } from "../../jobs/job-runner.ts";
import { runAdLifecycleJobs } from "./ads.service.ts";

export function adsJobs(): JobDefinition[] {
  return [
    {
      name: "ad:lifecycle",
      intervalMs: 5 * 60_000,
      run: async () => {
        const r = await runAdLifecycleJobs();
        if (r.expired || r.activated || r.paused) {
          console.log(`[jobs] ad:lifecycle expired=${r.expired} activated=${r.activated} paused=${r.paused}`);
        }
      },
    },
  ];
}
