// tests/try-on-plan-grant.test.ts
//
// Regression coverage for the appendLedger P2002 transaction-abort fix
// (verified against real PostgreSQL — see docs/audits/VIRTUAL_TRY_ON_DESIGN.md
// §19). The plan-grant idempotency key `plan-grant:{vendor}:{month}` is
// re-attempted on EVERY PLAN-pool selection, so the old create+P2002-catch
// recovery crashed inside the reservation's interactive transaction
// (Postgres 25P02) — every PLAN try after the first failed with a 500.
//
//   PG1 repeated plan grants, same vendor/month → one GRANT row, no error
//   PG2 multiple PLAN reservations in the same month all succeed
//   PG3 concurrent duplicate grants → exactly one ledger entry
//   PG4 reserve/confirm/refund idempotency unchanged (spot checks)
//
// Run: ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/try-on-plan-grant.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeDb, makeDb, makePhoto, makeServices, makeJobs,
  USER, VENDOR, PRODUCT,
} from "./helpers/tryon-fake-db.ts";

const planGrants = (db: FakeDb) =>
  db.ledger.filter((l) => l.reason === "GRANT" && l.pool === "PLAN" && l.idempotencyKey.startsWith("plan-grant:"));

// ── PG1+PG2: repeated plan grants and multiple PLAN reservations ────────

test("PG1/PG2 second+ PLAN reservation same month reuses grant — no error, one GRANT row", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings, { planCredits: 5 });

  // Exhaust the 3 USER_FREE tries (RENDERING holds count as used).
  for (let i = 0; i < 3; i++) {
    const photo = makePhoto(db);
    await reservations.createReservation({ userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: `pg-free-${i}` });
  }

  // First PLAN try → lazy grant +5, RESERVE -1.
  const p1 = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: makePhoto(db).id, type: "", idempotencyKey: "pg-plan-1",
  });
  assert.equal(p1.reservation.pool, "PLAN");
  assert.equal(planGrants(db).length, 1);

  // Second PLAN try same vendor/month → ensurePlanGrant hits the SAME
  // idempotency key. Pre-fix this threw inside the tx (P2002→25P02→500).
  const p2 = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: makePhoto(db).id, type: "", idempotencyKey: "pg-plan-2",
  });
  assert.equal(p2.reservation.pool, "PLAN");
  assert.equal(p2.reservation.id !== p1.reservation.id, true);

  // Third for good measure — grant must still be a single row.
  const p3 = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: makePhoto(db).id, type: "", idempotencyKey: "pg-plan-3",
  });
  assert.equal(p3.reservation.pool, "PLAN");

  assert.equal(planGrants(db).length, 1, "exactly one plan-grant ledger row");
  assert.equal(planGrants(db)[0].delta, 5);
  const planReserves = db.ledger.filter((l) => l.reason === "RESERVE" && l.pool === "PLAN");
  assert.equal(planReserves.length, 3, "each PLAN reservation debited once");
});

// ── PG3: concurrent duplicate grants → one entry ────────────────────────

test("PG3 concurrent grantCredits with same key write exactly one ledger row", async () => {
  const { db, settings } = makeDb();
  const { credits } = makeServices(db, settings);
  const [a, b] = await Promise.all([
    credits.grantCredits({ pool: "WALLET", amount: 25, vendorId: VENDOR, periodKey: "ALL", idempotencyKey: "pg-dup-grant" }),
    credits.grantCredits({ pool: "WALLET", amount: 25, vendorId: VENDOR, periodKey: "ALL", idempotencyKey: "pg-dup-grant" }),
  ]);
  assert.equal(a.id, b.id);
  const rows = db.ledger.filter((l) => l.idempotencyKey === "pg-dup-grant");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].delta, 25);
  assert.equal(await credits.ledgerBalance({ pool: "WALLET", vendorId: VENDOR, periodKey: "ALL" }), 25);
});

// ── PG4: reserve/confirm/refund idempotency intact after upsert switch ──

test("PG4 reserve/confirm/refund ledger idempotency unchanged", async () => {
  const { db, settings } = makeDb();
  const { credits, reservations } = makeServices(db, settings);
  const photo = makePhoto(db);
  const { reservation } = await reservations.createReservation({
    userId: USER, productId: PRODUCT, photoId: photo.id, type: "", idempotencyKey: "pg-idem",
  });

  // Duplicate hold on the same reservation id → one RESERVE row.
  await credits.recordHold({ id: reservation.id, pool: "USER_FREE" as any, vendorId: VENDOR, userId: USER, credits: 1, heldAt: reservation.heldAt }, db as any);
  await credits.recordHold({ id: reservation.id, pool: "USER_FREE" as any, vendorId: VENDOR, userId: USER, credits: 1, heldAt: reservation.heldAt }, db as any);
  assert.equal(db.ledger.filter((l) => l.idempotencyKey === `reserve:${reservation.id}`).length, 1);

  // Render → CONFIRM marker once; duplicate confirm is a no-op upsert.
  const jobs = makeJobs(db, settings, credits, { sweepExpired: async () => 0 });
  await jobs[0].run({ signal: new AbortController().signal, now: db.now });
  await credits.recordConfirm({ id: reservation.id, pool: "USER_FREE" as any, vendorId: VENDOR, userId: USER, credits: 1, heldAt: reservation.heldAt }, db as any);
  assert.equal(db.reservations.get(reservation.id).status, "CONFIRMED");
  assert.equal(db.ledger.filter((l) => l.idempotencyKey === `confirm:${reservation.id}`).length, 1);

  // Refund of CONFIRMED refused; refund path itself still atomic+idempotent
  // (covered by AT1/AT2 — spot-check the ledger keys here).
  const refused = await credits.refund(reservation.id, "REFUND", db as any);
  assert.equal(refused.ok, false);
  assert.equal(db.ledger.filter((l) => l.reason === "REFUND").length, 0);
});
