// tests/try-on-credits.test.ts
//
// Try-on credit ledger core (no DB): balance derivation, idempotent appends,
// hold accounting, refund-once semantics.
//   npx tsx --test tests/try-on-credits.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { createTryOnCreditsService, type TryOnCreditsDb, type LedgerEntryInput } from "../src/modules/try-on/credits.service.ts";
import { tryOnPeriodKey, tryOnPeriodRange, isMonthlyPool } from "../src/modules/try-on/try-on.periods.ts";

/* ── fake prisma ─────────────────────────────────────────────────────── */

function fakeDb() {
  const ledger: any[] = [];
  const reservations: any[] = [];
  const db: TryOnCreditsDb = {
    tryOnCreditLedger: {
      async create({ data }: any) {
        if (ledger.some((r) => r.idempotencyKey === data.idempotencyKey)) {
          const err: any = new Error("Unique constraint failed");
          err.code = "P2002";
          throw err;
        }
        const row = { id: `led_${ledger.length + 1}`, createdAt: new Date(), ...data };
        ledger.push(row);
        return row;
      },
      async createMany({ data, skipDuplicates }: any) {
        let count = 0;
        for (const d of data) {
          if (ledger.some((r) => r.idempotencyKey === d.idempotencyKey)) {
            if (!skipDuplicates) { const err: any = new Error("Unique constraint failed"); err.code = "P2002"; throw err; }
            continue;
          }
          ledger.push({ id: `led_${ledger.length + 1}`, createdAt: new Date(), ...d });
          count++;
        }
        return { count };
      },
      async findUnique({ where }: any) {
        return ledger.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null;
      },
      async aggregate({ where, _sum }: any) {
        const rows = ledger.filter((r) => matchWhere(r, where));
        return { _sum: { delta: rows.reduce((s, r) => s + (r.delta ?? 0), 0) } };
      },
      async findMany({ where }: any = {}) {
        return ledger.filter((r) => !where || matchWhere(r, where));
      },
    },
    tryOnReservation: {
      async aggregate({ where, _sum }: any) {
        const rows = reservations.filter((r) => matchWhere(r, where));
        return { _sum: { credits: rows.reduce((s, r) => s + (r.credits ?? 0), 0) } };
      },
      async findUnique({ where }: any) {
        return reservations.find((r) => r.id === where.id) ?? null;
      },
      async updateMany({ where, data }: any) {
        let count = 0;
        for (const r of reservations) {
          if (r.id === where.id && (!where.status || where.status.in.includes(r.status))) {
            Object.assign(r, data);
            count++;
          }
        }
        return { count };
      },
    },
  };
  return { db, ledger, reservations };
}

function matchWhere(row: any, where: Record<string, any>): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("in" in v) { if (!v.in.includes(row[k])) return false; continue; }
      if ("gte" in v || "lt" in v) {
        const t = new Date(row[k]).getTime();
        if (v.gte && t < v.gte.getTime()) return false;
        if (v.lt && t >= v.lt.getTime()) return false;
        continue;
      }
    }
    if (row[k] !== v) return false;
  }
  return true;
}

const NOW = new Date("2026-12-07T10:00:00.000Z"); // Dhaka 16:00 → period 2026-12

function makeReservation(over: Partial<any> = {}) {
  return {
    id: "res_1",
    pool: "PLAN",
    vendorId: "ven_1",
    userId: "usr_1",
    credits: 2,
    status: "HELD",
    heldAt: NOW,
    ...over,
  };
}

/* ── periods ─────────────────────────────────────────────────────────── */

test("period key: monthly pools bucket by Dhaka month, others ALL", () => {
  assert.equal(tryOnPeriodKey(true, NOW), "2026-12");
  assert.equal(tryOnPeriodKey(false, NOW), "ALL");
  assert.equal(isMonthlyPool("USER_FREE"), true);
  assert.equal(isMonthlyPool("PLAN"), true);
  assert.equal(isMonthlyPool("WALLET"), false);
  assert.equal(isMonthlyPool("TEST"), false);
  // Dhaka midnight boundary: 2026-11-30T18:30Z = Dec 1 00:30 Dhaka
  assert.equal(tryOnPeriodKey(true, new Date("2026-11-30T18:30:00Z")), "2026-12");
  assert.equal(tryOnPeriodKey(true, new Date("2026-11-30T17:30:00Z")), "2026-11");
});

test("period range covers the Dhaka month in UTC", () => {
  const r = tryOnPeriodRange("2026-12")!;
  assert.equal(r.start.toISOString(), "2026-11-30T18:00:00.000Z");
  assert.equal(r.end.toISOString(), "2026-12-31T18:00:00.000Z");
  assert.equal(tryOnPeriodRange("ALL"), null);
});

/* ── ledger math ─────────────────────────────────────────────────────── */

test("grant → balance reflects positive delta", async () => {
  const { db, ledger } = fakeDb();
  const svc = createTryOnCreditsService(db);
  await svc.grantCredits({ pool: "WALLET", vendorId: "ven_1", amount: 50, idempotencyKey: "grant:1" });
  assert.equal(await svc.ledgerBalance({ pool: "WALLET", vendorId: "ven_1" }), 50);
  assert.equal(ledger.length, 1);
});

test("grant is idempotent on key", async () => {
  const { db, ledger } = fakeDb();
  const svc = createTryOnCreditsService(db);
  const a = await svc.grantCredits({ pool: "TEST", amount: 10, idempotencyKey: "g:1" });
  const b = await svc.grantCredits({ pool: "TEST", amount: 10, idempotencyKey: "g:1" });
  assert.equal(a.id, b.id);
  assert.equal(ledger.length, 1);
  assert.equal(await svc.ledgerBalance({ pool: "TEST" }), 10);
});

test("hold subtracts from available; confirm leaves debit; refund restores", async () => {
  const { db, ledger, reservations } = fakeDb();
  const svc = createTryOnCreditsService(db);
  await svc.grantCredits({ pool: "PLAN", vendorId: "ven_1", amount: 100, periodKey: "2026-12", idempotencyKey: "g:plan" });

  const res = makeReservation();
  reservations.push(res);
  await svc.recordHold(res);

  // balance −100 (reserve debit), held +2 → available = 100 − 100 − 2? No:
  // ledgerBalance = 100 − 2 = 98; heldCredits = 2 → available = 96.
  assert.equal(await svc.ledgerBalance({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 98);
  assert.equal(await svc.heldCredits({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 2);
  assert.equal(await svc.available({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 96);

  // confirm: status → CONFIRMED removes the hold; ledger gains a 0-delta marker.
  res.status = "CONFIRMED";
  await svc.recordConfirm(res);
  assert.equal(await svc.heldCredits({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 0);
  assert.equal(await svc.available({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 98);
  assert.equal(ledger.filter((r) => r.reason === "CONFIRM").length, 1);
});

test("refund is once-only and restores availability", async () => {
  const { db, reservations } = fakeDb();
  const svc = createTryOnCreditsService(db);
  await svc.grantCredits({ pool: "PLAN", vendorId: "ven_1", amount: 10, periodKey: "2026-12", idempotencyKey: "g:p" });
  const res = makeReservation({ id: "res_x", credits: 4 });
  reservations.push(res);
  await svc.recordHold(res);

  const r1 = await svc.refund("res_x");
  assert.deepEqual(r1, { ok: true, refunded: 4 });
  assert.equal(res.status, "REFUNDED");

  // second refund: already refunded → no-op, no double credit
  const r2 = await svc.refund("res_x");
  assert.equal((r2 as any).already, true);
  assert.equal(await svc.ledgerBalance({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 10);
  assert.equal(await svc.available({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 10);
});

test("refund of a CONFIRMED reservation is refused", async () => {
  const { db, reservations } = fakeDb();
  const svc = createTryOnCreditsService(db);
  const res = makeReservation({ id: "res_c", status: "CONFIRMED" });
  reservations.push(res);
  const r = await svc.refund("res_c");
  assert.deepEqual(r, { ok: false, reason: "ALREADY_CONFIRMED" });
});

test("expire path refunds with EXPIRE reason", async () => {
  const { db, reservations, ledger } = fakeDb();
  const svc = createTryOnCreditsService(db);
  await svc.grantCredits({ pool: "USER_FREE", userId: "usr_1", amount: 6, periodKey: "2026-12", idempotencyKey: "g:u" });
  const res = makeReservation({ id: "res_e", pool: "USER_FREE", vendorId: "ven_1", credits: 2 });
  reservations.push(res);
  await svc.recordHold(res);
  await svc.refund("res_e", "EXPIRE");
  assert.equal(res.status, "EXPIRED");
  assert.equal(ledger.find((r) => r.reason === "EXPIRE")?.delta, 2);
  assert.equal(await svc.available({ pool: "USER_FREE", userId: "usr_1", periodKey: "2026-12" }), 6);
});

test("monthly hold only counts inside its Dhaka period", async () => {
  const { db, reservations } = fakeDb();
  const svc = createTryOnCreditsService(db);
  await svc.grantCredits({ pool: "PLAN", vendorId: "ven_1", amount: 10, periodKey: "2026-12", idempotencyKey: "g:m" });
  // hold from November must not reduce December availability
  reservations.push(makeReservation({ id: "old", heldAt: new Date("2026-11-15T00:00:00Z") }));
  assert.equal(await svc.heldCredits({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 0);
  reservations.push(makeReservation({ id: "new", heldAt: new Date("2026-12-01T00:00:00Z") }));
  assert.equal(await svc.heldCredits({ pool: "PLAN", vendorId: "ven_1", periodKey: "2026-12" }), 2);
});

test("concurrent-style double hold on same key writes one ledger row", async () => {
  const { db, ledger } = fakeDb();
  const svc = createTryOnCreditsService(db);
  const res = makeReservation({ id: "res_dup" });
  const [a, b] = await Promise.all([svc.recordHold(res), svc.recordHold(res)]);
  assert.equal(a.id, b.id);
  assert.equal(ledger.filter((r) => r.idempotencyKey === "reserve:res_dup").length, 1);
});
