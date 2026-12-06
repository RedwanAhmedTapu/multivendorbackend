// src/modules/courier/sync/sync.jobs.ts
//
// Scheduled location sync is retired.
//
// Sync is now admin-initiated only: the environment (SANDBOX | PRODUCTION) is
// chosen in the Courier admin UI and sent explicitly on every call. An
// unattended job has no UI switch to read, and defaulting it to either
// environment would violate the rule that the backend never assumes an
// environment. Keeping this function (returning no jobs) preserves the server
// registration site while removing COURIER_AUTO_SYNC as a sync switch.

import type { JobDefinition } from "../../../jobs/job-runner.ts";

export function courierSyncJobs(): JobDefinition[] {
  return [];
}
