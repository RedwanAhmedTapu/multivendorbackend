// tests/subscription-feature-catalogue.test.ts
//
// The canonical feature catalogue (pos, accounting, email_service,
// sms_service, virtual_try_on) and the enforcement contract every feature
// module shares. Email/SMS/Virtual Try-On have no vendor service in this
// codebase yet; these tests pin the entitlement contract they must mount so a
// future endpoint cannot silently ship ungated.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeBillingDb } from "./support/fake-billing-db.ts";
import { CANONICAL_FEATURES, seedFeatures } from "../src/seed-subscription-features.ts";
import { requireFeature } from "../src/modules/subscriptions/require-feature.middleware.ts";

test("the catalogue covers every supported feature exactly once", () => {
  assert.deepEqual(CANONICAL_FEATURES.map((f) => f.key), ["pos", "accounting", "email_service", "sms_service", "virtual_try_on"]);
});

test("seeding is idempotent and never overwrites an admin-tuned row", async () => {
  const db = createFakeBillingDb({
    subscriptionFeature: [{ id: "F_ACC", key: "accounting", name: "Finance (renamed)", enforced: false, isActive: true, limitDefs: [] }],
  });
  const first = await seedFeatures(db);
  assert.deepEqual(first, { created: 4, total: 5 });
  const again = await seedFeatures(db);
  assert.deepEqual(again, { created: 0, total: 5 });
  assert.equal(db.tables.subscriptionFeature.length, 5);
  const acc = db.tables.subscriptionFeature.find((f: any) => f.key === "accounting");
  assert.deepEqual([acc.name, acc.enforced], ["Finance (renamed)", false], "existing configuration is preserved");
  const created = db.tables.subscriptionFeature.filter((f: any) => f.key !== "accounting");
  assert.ok(created.every((f: any) => f.enforced === true && f.isActive === true), "new rows are enforced by default");
});

// ── shared gate contract ────────────────────────────────────────────────────

function res() {
  const r: any = { statusCode: 200, headers: {} as Record<string, string>, body: undefined };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  r.setHeader = (k: string, v: string) => (r.headers[k] = v);
  return r;
}
const deny = { granted: false, allowed: false, reason: "FEATURE_NOT_IN_PLAN", enforced: true, monitor: false, limits: {}, subscription: { state: "EXPIRED" } };
const stub = (ent: any) => () => ({ entitlementFor: async () => ent, consumeUsage: async () => null }) as any;
const run = async (mw: any, req: any) => {
  const r = res();
  let nexted = false;
  await mw(req, r, () => (nexted = true));
  return { r, nexted };
};

test("email, SMS and virtual try-on mount the same gate: 402 without the feature, pass with it", async () => {
  for (const key of ["email_service", "sms_service", "virtual_try_on"]) {
    const vendorReq = { user: { role: "VENDOR", vendorId: "V1" } };
    const out = await run(requireFeature(key, {}, stub(deny)), vendorReq);
    assert.deepEqual([out.r.statusCode, out.r.body.code, out.nexted], [402, "FEATURE_NOT_IN_PLAN", false], key);
    const ok = await run(requireFeature(key, {}, stub({ ...deny, granted: true, allowed: true, reason: null })), vendorReq);
    assert.equal(ok.nexted, true, key);
  }
});
