// src/modules/vendor-storage/storage-cleanup.jobs.ts
//
// Retries R2 object deletions that could not be confirmed on the first attempt
// (network error, throttling, credential blip). The job row is written BEFORE
// the delete is attempted, so a crash mid-delete still leaves durable work.
//
// Idempotent by construction: each tick re-verifies the reference set, and a
// key that has come back into use is resolved as "reclaimed" instead of being
// deleted.
//
// Runs only when JOBS_ENABLED=1 (same switch as every other job); the admin
// endpoint POST /api/vendor-storage/admin/cleanup-sweep can trigger it on
// demand in environments where the runner is off.

import type { JobDefinition } from "../../jobs/job-runner.ts";
import { runCleanupSweep, type StorageLifecycleDeps } from "../../services/storage-lifecycle.service.ts";

export function storageCleanupJobs(deps?: StorageLifecycleDeps): JobDefinition[] {
  return [
    {
      name: "storage:r2-deletion-sweep",
      intervalMs: 5 * 60_000,
      lockTtlMs: 4 * 60_000,
      run: async ({ signal }) => {
        if (signal.aborted) return;
        const result = await runCleanupSweep(deps, { limit: 100 });
        if (result.attempted > 0) {
          console.log(
            `[jobs] storage:r2-deletion-sweep attempted=${result.attempted} deleted=${result.deleted} ` +
              `reclaimed=${result.retained} failed=${result.failed}`,
          );
        }
      },
    },
  ];
}
