// tests/try-on-atomicity.test.ts
//
// Regression coverage for the three MEDIUM findings fixed in the
// remediation phase (see docs/audits/VIRTUAL_TRY_ON_DESIGN.md §18):
//
//   AT1 refund atomicity   — a ledger-write failure mid-refund must roll the
//                            status flip back (no REFUNDED-without-credit).
//   AT2 duplicate refund   — repeated/concurrent refunds write ONE entry.
//   AT3 confirm atomicity  — a failure inside the success commit must never
//                            leave CONFIRMED-without-resultKey; the worker
//                            error path refunds instead.
//   AT4 concurrent settle  — two render ticks racing settle exactly once.
//   AT5 TEST budget        — TEST-pool renders never consume
//                            platformMonthlyBudgetCredits.
//   AT6 invariant sweep    — CONFIRMED-without-resultKey rows are flagged.
//
// Run: ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/try-on-atomicity.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeDb, makeDb, makePhoto, makeServices, makeJobs,
  USER, VENDOR, PRODUCT, MONTH,
} from "./helpers/tryon-fake-db.ts";

const tick = (jobs: any[], db: FakeDb, i = 0) => jobs[i].run({ signal: new AbortController().signal, now: db.now });

// ── AT1: refund is atomic ───────────────────────────────────────────────

test("AT1 ledger failure mid-refund rolls back the status flip", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at1",
  });
  assert.equal(reservation.status, "RENDERING");

  // One-shot fault: the REFUND ledger insert throws (simulates crash/DB error
  // between the status update and the credit write in the OLD code).
  const origCreateMany = db.tryOnCreditLedger.createMany;
  let tripped = false;
  db.tryOnCreditLedger.createMany = async (args: any) => {
    if (args.data?.[0]?.reason === "REFUND" && !tripped) { tripped = true; throw new Error("simulated crash"); }
    return origCreateMany(args);
  };

  await assert.rejects(credits.refund(reservation.id, "REFUND", db as any));

  // Atomic tx: the status flip rolled back with the ledger write.
  assert.equal(db.reservations.get(reservation.id).status, "RENDERING");
  assert.ok(!db.ledger.some((l) => l.reason === "REFUND" && l.reservationId === reservation.id));

  // Retry succeeds cleanly.
  const out = await credits.refund(reservation.id, "REFUND", db as any);
  assert.equal(out.ok, true);
  assert.equal(db.reservations.get(reservation.id).status, "REFUNDED");
  assert.ok(db.ledger.some((l) => l.reason === "REFUND" && l.delta === 1));
});

// ── AT2: duplicate refunds are single-entry ─────────────────────────────

test("AT2 concurrent duplicate refunds write exactly one REFUND entry", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at2",
  });

  const [a, b] = await Promise.all([
    credits.refund(reservation.id, "REFUND", db as any),
    credits.refund(reservation.id, "REFUND", db as any),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  const refunds = db.ledger.filter((l) => l.reason === "REFUND" && l.reservationId === reservation.id);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].delta, 1);
  assert.equal(db.reservations.get(reservation.id).status, "REFUNDED");

  // Third call is a no-op.
  const c = await credits.refund(reservation.id, "REFUND", db as any);
  assert.equal(c.already, true);
  assert.equal(db.ledger.filter((l) => l.reason === "REFUND" && l.reservationId === reservation.id).length, 1);
});

// ── AT3: confirm commit is atomic ───────────────────────────────────────

test("AT3 render-write failure inside success commit → refund, never CONFIRMED-without-key", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at3",
  });

  // One-shot fault on the render SUCCEEDED update — sits INSIDE the atomic
  // commit in the fixed code (was a separate write after CONFIRMED before).
  const origUpdate = db.tryOnRender.update;
  let tripped = false;
  db.tryOnRender.update = async (args: any) => {
    if (args.data?.status === "SUCCEEDED" && !tripped) { tripped = true; throw new Error("simulated crash"); }
    return origUpdate(args);
  };

  const jobs = makeJobs(db, settings, credits, { sweepExpired: async () => 0 });
  await tick(jobs, db);

  const res = db.reservations.get(reservation.id);
  const render = [...db.renders.values()].find((r) => r.reservationId === reservation.id);
  // Never CONFIRMED without keys; worker error path refunded the hold.
  assert.notEqual(res.status, "CONFIRMED");
  assert.equal(render.resultKey, null);
  assert.equal(res.status, "REFUNDED");
  assert.ok(db.ledger.some((l) => l.reason === "REFUND" && l.reservationId === reservation.id));
  // Net USER_FREE ledger back to zero.
  const avail = await credits.available({ pool: "USER_FREE", userId: USER, vendorId: VENDOR, periodKey: MONTH });
  assert.equal(avail, 0);
});

// ── AT4: concurrent settlement ──────────────────────────────────────────

test("AT4 two racing render ticks settle the reservation exactly once", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at4",
  });

  const jobs = makeJobs(db, settings, credits, { sweepExpired: async () => 0 });
  await Promise.all([tick(jobs, db), tick(jobs, db)]);

  const res = db.reservations.get(reservation.id);
  assert.equal(res.status, "CONFIRMED");
  const confirms = db.ledger.filter((l) => l.reason === "CONFIRM" && l.reservationId === reservation.id);
  assert.equal(confirms.length, 1);
  const render = [...db.renders.values()].find((r) => r.reservationId === reservation.id);
  assert.equal(render.status, "SUCCEEDED");
  assert.ok(render.resultKey?.includes(reservation.id));
  assert.ok(render.resultThumbKey?.includes(reservation.id));
});

// ── AT5: TEST pool excluded from platform budget ────────────────────────

test("AT5 TEST renders never consume platformMonthlyBudgetCredits", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  // Cap the platform budget at exactly 1 credit — any TEST spend counted
  // against it would exhaust the budget and block the next USER_FREE try.
  await settings.putDefaults({ platformMonthlyBudgetCredits: 1 });

  // Admin TEST grant + a forced-TEST reservation that renders to CONFIRMED.
  await credits.grantCredits({
    pool: "TEST", amount: 10, vendorId: VENDOR, periodKey: "ALL",
    idempotencyKey: "test-grant-at5", note: "atomicity test",
  }, db as any);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at5-test",
    forcePool: "TEST",
  });
  assert.equal(reservation.pool, "TEST");
  const jobs = makeJobs(db, settings, credits, { sweepExpired: async () => 0 });
  await tick(jobs, db);
  assert.equal(db.reservations.get(reservation.id).status, "CONFIRMED");

  // A real USER_FREE try must still get the full budget — TEST spend (1
  // RESERVE debit this month) is excluded, so budgetLeft = 1 >= cost.
  const photo2 = makePhoto(db);
  const r1 = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo2.id, type: "", idempotencyKey: "at5-free-1",
  });
  assert.equal(r1.reservation.pool, "USER_FREE");
  await tick(jobs, db);
  assert.equal(db.reservations.get(r1.reservation.id).status, "CONFIRMED");

  // Now the budget IS consumed by the real USER_FREE RESERVE: the next try
  // falls through USER_FREE → PLAN (priority order preserved, planCredits=5).
  const photo3 = makePhoto(db);
  const r2 = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo3.id, type: "", idempotencyKey: "at5-free-2",
  });
  assert.equal(r2.reservation.pool, "PLAN");
});

// ── AT6: sweeper flags CONFIRMED-without-resultKey ─────────────────────

test("AT6 invariant sweep marks CONFIRMED reservation missing resultKey as FAILED", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "at6",
  });
  // Simulate the legacy broken state: CONFIRMED but render has no keys.
  db.reservations.get(reservation.id).status = "CONFIRMED";
  db.reservations.get(reservation.id).confirmedAt = db.now;
  const render = [...db.renders.values()][0];
  render.status = "SUCCEEDED";
  render.resultKey = null;
  render.resultThumbKey = null;

  const jobs = makeJobs(db, settings, credits, { sweepExpired: async () => 0 });
  await tick(jobs, db, 1); // reservation-sweeper

  const after = [...db.renders.values()].find((r) => r.reservationId === reservation.id);
  assert.equal(after.status, "FAILED");
  assert.equal(after.error, "confirmed_missing_result_key");
});
