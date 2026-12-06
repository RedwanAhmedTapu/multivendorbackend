// src/modules/commission/commission.jobs.ts
//
// Daily badge refresh. Re-runs every active AUTOMATIC badge rule so the
// auto-assigned vendor set follows the last 90 days of orders without an admin
// clicking Recalculate. Manual assignments are never touched and a repeated
// tick changes nothing.

import type { JobDefinition } from "../../jobs/job-runner.ts";
import { recalculateAutomaticBadges } from "./badge.service.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 10 * 60 * 1000;

export function commissionJobs(recalculate = recalculateAutomaticBadges): JobDefinition[] {
  return [
    {
      name: "commission:badge-recalculate",
      intervalMs: DAY_MS,
      lockTtlMs: LOCK_TTL_MS,
      run: async () => {
        const results = await recalculate();
        if (results.length) {
          const added = results.reduce((sum, r) => sum + r.added, 0);
          const removed = results.reduce((sum, r) => sum + r.removed, 0);
          console.log(`[jobs] commission:badge-recalculate refreshed ${results.length} badge(s) (+${added} / -${removed})`);
        }
      },
    },
  ];
}
