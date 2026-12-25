// tests/job-activation.test.ts
//
// P1-1 release gate: VENDOR_ACCEPTANCE_JOBS_ENABLED must activate ONLY the
// vendor-order acceptance timeout job when JOBS_ENABLED is off, preserve the
// historical all-jobs behavior when JOBS_ENABLED=1, and never double-register
// when both flags are set. resolveJobActivation is the single decision point
// server.ts uses; the runner itself (Redis lock, TTL, batch, abort) is shared.
//   npx tsx --test tests/job-activation.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveJobActivation } from "../src/jobs/job-runner.ts";
import { vendorOrderAcceptanceJobs } from "../src/modules/vendor-order-acceptance/jobs.ts";

test("both flags absent → no runner at all (default disabled)", () => {
  assert.equal(resolveJobActivation({}), "none");
  assert.equal(resolveJobActivation({ JOBS_ENABLED: "0", VENDOR_ACCEPTANCE_JOBS_ENABLED: "0" }), "none");
  // Only exact "1" enables — truthy strings do not.
  assert.equal(resolveJobActivation({ JOBS_ENABLED: "true" }), "none");
  assert.equal(resolveJobActivation({ VENDOR_ACCEPTANCE_JOBS_ENABLED: "yes" }), "none");
});

test("JOBS_ENABLED=1 alone → all jobs (historical behavior, acceptance included)", () => {
  assert.equal(resolveJobActivation({ JOBS_ENABLED: "1" }), "all");
});

test("VENDOR_ACCEPTANCE_JOBS_ENABLED=1 alone → acceptance-only", () => {
  assert.equal(
    resolveJobActivation({ VENDOR_ACCEPTANCE_JOBS_ENABLED: "1" }),
    "acceptance-only",
  );
});

test("both flags set → all; the dedicated path must not also run (no duplicates)", () => {
  assert.equal(
    resolveJobActivation({ JOBS_ENABLED: "1", VENDOR_ACCEPTANCE_JOBS_ENABLED: "1" }),
    "all",
  );
});

test("the dedicated path registers exactly the acceptance job set (timeout + reminders)", () => {
  const jobs = vendorOrderAcceptanceJobs();
  assert.equal(jobs.length, 2);
  assert.deepEqual(
    jobs.map((j) => j.name).sort(),
    ["vendor-order:acceptance-reminder", "vendor-order:acceptance-timeout"],
  );
  for (const j of jobs) assert.equal(j.intervalMs, 5 * 60 * 1000);
});
