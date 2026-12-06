// tests/courier-sync-endpoint-guard.test.ts
//
// Endpoint and environment guards:
//   · a SANDBOX sync may only call an allowlisted sandbox host — even when the
//     UI supplies the environment, so a client cannot widen where test traffic
//     goes
//   · PRODUCTION sync is allowed by design (the admin confirms it in the UI);
//     there is no env-var gate and no sandbox host allowlist for production
//   · a missing/invalid environment is refused before a run row exists — the
//     service never defaults to PRODUCTION (or SANDBOX)
//   · resume/cancel name the run's environment and refuse a mismatch
//
//   npx tsx --test tests/courier-sync-endpoint-guard.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry } from "../src/modules/courier/providers/registry.ts";
import { createSyncService } from "../src/modules/courier/sync/sync.service.ts";
import {
  createFakeSyncDb,
  makeAdapter,
  makeProvider,
  makeRun,
} from "./helpers/courier-sync-fake-db.ts";

function serviceWith(db: any, registry: AdapterRegistry, extra: Record<string, any> = {}) {
  return createSyncService({
    db,
    registry,
    now: () => new Date(),
    sleep: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    runInBackground: false,
    ...extra,
  });
}

const isGuardError = (err: any) => err?.code === "SYNC_ENDPOINT_NOT_SANDBOX";

test("an allowlisted pathao sandbox host syncs", async () => {
  const provider = makeProvider({ slug: "pathao" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }]);
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.equal(run.environment, "SANDBOX");
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].status, "COMPLETED");
});

test("the redx sandbox host is allowlisted", async () => {
  const provider = makeProvider({ slug: "redx" });
  const { db } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("redx", [{ items: [], nextCheckpoint: null }]);
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  const run = await service.startSync({ provider: provider.id, environment: "SANDBOX" });
  assert.equal(run.status, "COMPLETED");
});

test("a sandbox run pointing at an unlisted host is refused before any call or run row", async () => {
  const provider = makeProvider({ sandboxBaseUrl: "https://api-hermes.pathao.com" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  let calls = 0;
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }], {
    onPage: () => {
      calls += 1;
    },
  });
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  await assert.rejects(() => service.startSync({ provider: provider.id, environment: "SANDBOX" }), isGuardError);
  assert.equal(calls, 0);
  assert.equal(state.runs.length, 0);
});

test("a sandbox run with a missing base URL is refused", async () => {
  const provider = makeProvider({ sandboxBaseUrl: null });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const service = serviceWith(db, new AdapterRegistry([makeAdapter("pathao", [])]));

  await assert.rejects(() => service.startSync({ provider: provider.id, environment: "SANDBOX" }), isGuardError);
  assert.equal(state.runs.length, 0);
});

test("the sandbox allowlist is enforced for the UI-supplied environment, not the provider row alone", async () => {
  // The UI always sends SANDBOX here; the guard must still refuse because the
  // provider row points at a production host.
  const provider = makeProvider({ sandboxBaseUrl: "https://api-hermes.pathao.com" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  let calls = 0;
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }], {
    onPage: () => {
      calls += 1;
    },
  });
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  await assert.rejects(
    () => service.startSync({ provider: provider.id, environment: "SANDBOX" }),
    isGuardError,
  );
  assert.equal(calls, 0);
  assert.equal(state.runs.length, 0);
});

test("a production run needs no env-var switch and skips the sandbox allowlist", async () => {
  // Unlisted sandbox URL on purpose: production must not consult it.
  const provider = makeProvider({ sandboxBaseUrl: "https://api-hermes.pathao.com" });
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }]);
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  const run = await service.startSync({ provider: provider.id, environment: "PRODUCTION" });
  assert.equal(run.environment, "PRODUCTION");
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].status, "COMPLETED");
});

test("a missing environment is rejected before any run row exists — no default", async () => {
  const provider = makeProvider();
  const { db, state } = createFakeSyncDb({ providers: [provider] });
  let calls = 0;
  const adapter = makeAdapter("pathao", [{ items: [], nextCheckpoint: null }], {
    onPage: () => {
      calls += 1;
    },
  });
  const service = serviceWith(db, new AdapterRegistry([adapter]));

  await assert.rejects(
    () => service.startSync({ provider: provider.id } as any),
    (err: any) => err?.code === "ENVIRONMENT_REQUIRED",
  );
  assert.equal(calls, 0);
  assert.equal(state.runs.length, 0);
});

test("resuming a run with the other environment is refused", async () => {
  const provider = makeProvider();
  const run = makeRun({
    status: "FAILED",
    environment: "PRODUCTION",
    courierProviderId: provider.id,
    syncType: "LOCATIONS",
  });
  const { db, state } = createFakeSyncDb({ providers: [provider], runs: [run] });
  const service = serviceWith(db, new AdapterRegistry([makeAdapter("pathao", [])]));

  await assert.rejects(
    () => service.resumeRun(run.id, "SANDBOX"),
    (err: any) => err?.code === "ENVIRONMENT_MISMATCH",
  );
  assert.equal(state.runs[0].status, "FAILED");
});

test("cancelling a run with the other environment is refused", async () => {
  const provider = makeProvider();
  const run = makeRun({
    status: "RUNNING",
    environment: "PRODUCTION",
    courierProviderId: provider.id,
    syncType: "LOCATIONS",
  });
  const { db, state } = createFakeSyncDb({ providers: [provider], runs: [run] });
  const service = serviceWith(db, new AdapterRegistry([makeAdapter("pathao", [])]));

  await assert.rejects(
    () => service.cancelRun(run.id, "SANDBOX"),
    (err: any) => err?.code === "ENVIRONMENT_MISMATCH",
  );
  assert.equal(state.runs[0].status, "RUNNING");
});
