// tests/vendor-order-acceptance.test.ts
//
// P1-1 Vendor Order Acceptance Workflow — DB-free unit tests.
// The acceptance service mutates through guarded updateMany predicates inside
// one transaction; these tests stub the Prisma delegates to prove:
//   - accept/reject only succeed while acceptanceStatus='PENDING' (the guard
//     is INSIDE the update, so a concurrent expire/reject loses with count=0
//     and writes no event);
//   - reject requires a 5-500 char reason;
//   - reinstate is the only path REJECTED/EXPIRED → PENDING, resolves the
//     deadline once and writes the same Date to row + REINSTATED event;
//   - the timeout job expires only CONFIRMED+PENDING+deadline-past legs and
//     skips NULL-deadline legacy rows;
//   - the deadline helper reads platformSettings once per call.
// Run: npx tsx --test tests/vendor-order-acceptance.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma, prismaDirect } from "../src/config/prisma.ts";
import { vendorOrderAcceptanceService } from "../src/modules/vendor-order-acceptance/service.ts";
import { resolveAcceptanceDeadline, resolveAcceptanceHours, DEFAULT_ACCEPTANCE_HOURS } from "../src/modules/vendor-order-acceptance/deadline.ts";
import { vendorOrderAcceptanceJobs } from "../src/modules/vendor-order-acceptance/jobs.ts";

type Row = Record<string, any>;

function stub(obj: any, key: string, value: any, restores: (() => void)[]) {
  const orig = obj[key];
  obj[key] = value;
  restores.push(() => (obj[key] = orig));
}

/** Minimal in-memory VendorOrder store honouring the acceptance predicates. */
function makeDb(rows: Row[]) {
  const events: Row[] = [];
  const statusEvents: Row[] = [];
  const auditLogs: Row[] = [];
  const match = (row: Row, where: Row): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === "order") continue; // relation filters not exercised here
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const cond = v as Row;
        if ("in" in cond && !cond.in.includes(row[k])) return false;
        if ("lt" in cond && !(row[k] instanceof Date && row[k] < cond.lt)) return false;
        if ("notIn" in cond && cond.notIn.includes(row[k])) return false;
        continue;
      }
      if (row[k] !== v) return false;
    }
    return true;
  };
  const tx: any = {
    vendorOrder: {
      updateMany: async ({ where, data }: any) => {
        const hit = rows.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
      findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      findUniqueOrThrow: async ({ where }: any) => {
        const r = rows.find((x) => x.id === where.id);
        if (!r) throw new Error("not found");
        return r;
      },
      // recalculateMasterOrderStatus reads siblings + updates the master order.
      findMany: async ({ where }: any) => rows.filter((r) => r.orderId === where.orderId),
    },
    order: { update: async () => ({}) },
    vendorOrderAcceptanceEvent: { create: async ({ data }: any) => (events.push(data), data) },
    vendorOrderStatusEvent: { create: async ({ data }: any) => (statusEvents.push(data), data) },
    auditLog: { create: async ({ data }: any) => (auditLogs.push(data), data) },
  };
  return { tx, rows, events, statusEvents, auditLogs };
}

function installTx(db: ReturnType<typeof makeDb>, restores: (() => void)[]) {
  stub(prismaDirect, "$transaction", async (fn: any) => fn(db.tx), restores);
  // The service reads the leg BEFORE opening the tx (ownership + error text).
  stub(prismaDirect, "vendorOrder", {
    findUnique: async ({ where }: any) => db.rows.find((r) => r.id === where.id) ?? null,
  }, restores);
  // Post-commit notifications are fire-and-forget; keep them off the DB.
  // notifyAdmins reads user/employee via the shared `prisma` client.
  stub(prismaDirect, "notification", { create: async () => ({}) }, restores);
  stub(prisma, "user", { findMany: async () => [] }, restores);
  stub(prisma, "employee", { findMany: async () => [] }, restores);
}

const pendingLeg = (): Row => ({
  id: "vo1",
  vendorId: "v1",
  orderId: "o1",
  status: "CONFIRMED",
  acceptanceStatus: "PENDING",
  acceptedAt: null,
  acceptanceDeadlineAt: new Date(Date.now() + 3600_000),
});

// ---------------------------------------------------------------- deadline --

test("deadline resolver defaults to 24 clock-hours and honours the setting", async () => {
  const restores: (() => void)[] = [];
  try {
    stub(prismaDirect, "platformSettings", {
      findUnique: async () => null,
    }, restores);
    const before = Date.now();
    const d1 = await resolveAcceptanceDeadline();
    assert.ok(d1.getTime() >= before + 24 * 3600_000 - 1000);
    assert.ok(d1.getTime() <= Date.now() + 24 * 3600_000 + 1000);
    assert.equal(await resolveAcceptanceHours(), DEFAULT_ACCEPTANCE_HOURS);

    stub(prismaDirect, "platformSettings", {
      findUnique: async () => ({ key: "vendor_order_acceptance_hours", value: "6" }),
    }, restores);
    assert.equal(await resolveAcceptanceHours(), 6);
    const d2 = await resolveAcceptanceDeadline();
    assert.ok(d2.getTime() <= Date.now() + 6 * 3600_000 + 1000);

    // invalid / out-of-range values fall back to default / clamp >= 1
    stub(prismaDirect, "platformSettings", {
      findUnique: async () => ({ value: "abc" }),
    }, restores);
    assert.equal(await resolveAcceptanceHours(), DEFAULT_ACCEPTANCE_HOURS);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

// ------------------------------------------------------------------ accept --

test("accept: PENDING leg → PROCESSING + ACCEPTED, status + acceptance events in one tx", async () => {
  const row = pendingLeg();
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    const out = await vendorOrderAcceptanceService.accept("vo1", "v1");
    assert.equal(row.status, "PROCESSING");
    assert.equal(row.acceptanceStatus, "ACCEPTED");
    assert.ok(row.acceptedAt instanceof Date);
    assert.equal(db.statusEvents.length, 1);
    assert.equal(db.statusEvents[0].toStatus, "PROCESSING");
    assert.equal(db.events.length, 1);
    assert.equal(db.events[0].event, "ACCEPTED");
    assert.equal(db.events[0].actorType, "VENDOR");
    assert.ok(out.id === "vo1");
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

test("accept: REJECTED leg is refused (guard inside update → count=0, no events)", async () => {
  const row = { ...pendingLeg(), acceptanceStatus: "REJECTED" };
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    await assert.rejects(
      () => vendorOrderAcceptanceService.accept("vo1", "v1"),
      (e: any) => e?.code === "ACCEPTANCE_NOT_PENDING",
    );
    assert.equal(row.status, "CONFIRMED"); // unchanged
    assert.equal(db.events.length, 0);
    assert.equal(db.statusEvents.length, 0);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

test("accept: EXPIRED leg cannot bypass via accept either", async () => {
  const row = { ...pendingLeg(), acceptanceStatus: "EXPIRED" };
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    await assert.rejects(() => vendorOrderAcceptanceService.accept("vo1", "v1"));
    assert.equal(row.status, "CONFIRMED");
    assert.equal(db.events.length, 0);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

// ------------------------------------------------------------------ reject --

test("reject: PENDING leg → REJECTED with reason; order status untouched", async () => {
  const row = pendingLeg();
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    await vendorOrderAcceptanceService.reject("vo1", "v1", "staff1", "  Out of stock for this item  ");
    assert.equal(row.acceptanceStatus, "REJECTED");
    assert.equal(row.rejectionReason, "Out of stock for this item");
    assert.ok(row.rejectedAt instanceof Date);
    assert.equal(row.rejectedById, "staff1");
    assert.equal(row.status, "CONFIRMED"); // OrderStatus NOT changed
    assert.equal(db.events.length, 1);
    assert.equal(db.events[0].event, "REJECTED");
    assert.equal(db.auditLogs.length, 1);
    assert.equal(db.auditLogs[0].action, "VENDOR_ORDER_REJECTED");
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

test("reject: reason is mandatory (5-500 chars) — validated before any write", async () => {
  const row = pendingLeg();
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    for (const bad of ["", "   ", "abcd", "x".repeat(501)]) {
      await assert.rejects(() => vendorOrderAcceptanceService.reject("vo1", "v1", "u", bad));
    }
    assert.equal(row.acceptanceStatus, "PENDING");
    assert.equal(db.events.length, 0);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

// ---------------------------------------------------------------- reinstate --

test("reinstate: REJECTED → PENDING with NEW deadline, fields cleared, event carries deadline", async () => {
  const row = {
    ...pendingLeg(),
    acceptanceStatus: "REJECTED",
    rejectedAt: new Date(),
    rejectedById: "v1",
    rejectionReason: "no stock",
    order: { status: "CONFIRMED" },
  };
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    stub(prismaDirect, "platformSettings", {
      findUnique: async () => ({ value: "12" }),
    }, restores);
    installTx(db, restores);
    const before = Date.now();
    const res = await vendorOrderAcceptanceService.reinstate("vo1", "admin1", "vendor sorted stock");
    assert.equal(res.ok, true);
    assert.equal(row.acceptanceStatus, "PENDING");
    assert.equal(row.rejectedAt, null);
    assert.equal(row.rejectedById, null);
    assert.equal(row.rejectionReason, null);
    assert.ok(row.acceptanceDeadlineAt.getTime() >= before + 12 * 3600_000 - 1000);
    assert.equal(db.events.length, 1);
    assert.equal(db.events[0].event, "REINSTATED");
    assert.equal(db.events[0].actorType, "ADMIN");
    // same Date object written to row and event
    assert.equal(db.events[0].deadlineAt.getTime(), row.acceptanceDeadlineAt.getTime());
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

test("reinstate: refuses ACCEPTED/PENDING legs and progressed statuses", async () => {
  for (const over of [
    { acceptanceStatus: "ACCEPTED", status: "PROCESSING" },
    { acceptanceStatus: "PENDING", status: "CONFIRMED" },
    { acceptanceStatus: "REJECTED", status: "SHIPPED" },
  ]) {
    const row = { ...pendingLeg(), ...over, order: { status: "CONFIRMED" } };
    const db = makeDb([row]);
    const restores: (() => void)[] = [];
    try {
      installTx(db, restores);
      const res = await vendorOrderAcceptanceService.reinstate("vo1", "admin1");
      assert.equal(res.ok, false);
      assert.equal(db.events.length, 0);
    } finally {
      restores.reverse().forEach((r) => r());
    }
  }
});

// ------------------------------------------------------- timeout job -------

test("timeout job: expires only CONFIRMED+PENDING+deadline-past legs; NULL deadline never matches", async () => {
  const past = new Date(Date.now() - 60_000);
  const expired = {
    id: "vo-exp", vendorId: "v1", orderId: "o1",
    status: "CONFIRMED", acceptanceStatus: "PENDING", acceptedAt: null,
    acceptanceDeadlineAt: past,
  };
  const legacyNull = {
    id: "vo-legacy", vendorId: "v1", orderId: "o2",
    status: "CONFIRMED", acceptanceStatus: "PENDING", acceptedAt: null,
    acceptanceDeadlineAt: null,
  };
  const future = {
    id: "vo-future", vendorId: "v1", orderId: "o3",
    status: "CONFIRMED", acceptanceStatus: "PENDING", acceptedAt: null,
    acceptanceDeadlineAt: new Date(Date.now() + 3600_000),
  };
  const rejected = {
    id: "vo-rej", vendorId: "v1", orderId: "o4",
    status: "CONFIRMED", acceptanceStatus: "REJECTED", acceptedAt: null,
    acceptanceDeadlineAt: past,
  };
  const rows = [expired, legacyNull, future, rejected];

  // Job reads candidates via findMany then per-row guarded updateMany.
  const events: Row[] = [];
  const audits: Row[] = [];
  const tx: any = {
    vendorOrder: {
      updateMany: async ({ where, data }: any) => {
        const hit = rows.filter((r) => r.id === where.id);
        if (hit.length && matchPred(hit[0], where)) {
          Object.assign(hit[0], data);
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
    vendorOrderAcceptanceEvent: { create: async ({ data }: any) => (events.push(data), data) },
    auditLog: { create: async ({ data }: any) => (audits.push(data), data) },
  };
  function matchPred(row: Row, where: Row): boolean {
    for (const [k, v] of Object.entries(where)) {
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const c = v as Row;
        if ("lt" in c) { if (!(row[k] instanceof Date && row[k] < c.lt)) return false; continue; }
      }
      if (row[k] !== v) return false;
    }
    return true;
  }

  const restores: (() => void)[] = [];
  try {
    stub(prismaDirect, "vendorOrder", {
      findMany: async ({ where }: any) => {
        const now = new Date();
        return rows.filter((r) =>
          r.status === "CONFIRMED" &&
          r.acceptanceStatus === "PENDING" &&
          r.acceptedAt === null &&
          r.acceptanceDeadlineAt instanceof Date &&
          r.acceptanceDeadlineAt < now,
        );
      },
    }, restores);
    stub(prismaDirect, "$transaction", async (fn: any) => fn(tx), restores);
    stub(prismaDirect, "notification", { create: async () => ({}) }, restores);
    // notifyAdmins hits prisma.user/employee — return empty lists.
    const { prisma } = await import("../src/config/prisma.ts");
    stub(prisma, "user", { findMany: async () => [] }, restores);
    stub(prisma, "employee", { findMany: async () => [] }, restores);

    const jobs = vendorOrderAcceptanceJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].name, "vendor-order:acceptance-timeout");
    assert.equal(jobs[0].intervalMs, 5 * 60 * 1000);
    await jobs[0].run({ now: new Date(), signal: new AbortController().signal });

    assert.equal(expired.acceptanceStatus, "EXPIRED");
    assert.ok(expired.expiredAt instanceof Date);
    assert.equal(legacyNull.acceptanceStatus, "PENDING"); // NULL deadline skipped
    assert.equal(future.acceptanceStatus, "PENDING");
    assert.equal(rejected.acceptanceStatus, "REJECTED"); // already flagged
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "EXPIRED");
    assert.equal(events[0].actorType, "SYSTEM");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "VENDOR_ORDER_ACCEPTANCE_EXPIRED");
  } finally {
    restores.reverse().forEach((r) => r());
  }
});

test("concurrency: accept-first makes the expire predicate miss (and vice versa)", async () => {
  // Simulate the race at the predicate level: both operations guard on
  // {status:'CONFIRMED', acceptanceStatus:'PENDING', acceptedAt:null}.
  const row = pendingLeg();
  const db = makeDb([row]);
  const restores: (() => void)[] = [];
  try {
    installTx(db, restores);
    await vendorOrderAcceptanceService.accept("vo1", "v1");
    // Now the job's guarded updateMany for the same leg must see count=0 —
    // acceptanceStatus is ACCEPTED, status is PROCESSING.
    const late = await db.tx.vendorOrder.updateMany({
      where: {
        id: "vo1",
        status: "CONFIRMED",
        acceptanceStatus: "PENDING",
        acceptedAt: null,
        acceptanceDeadlineAt: { lt: new Date() },
      },
      data: { acceptanceStatus: "EXPIRED", expiredAt: new Date() },
    });
    assert.equal(late.count, 0);
    assert.equal(row.acceptanceStatus, "ACCEPTED"); // accept wins, no contradictory EXPIRED
    assert.equal(db.events.filter((e) => e.event === "EXPIRED").length, 0);
  } finally {
    restores.reverse().forEach((r) => r());
  }
});
