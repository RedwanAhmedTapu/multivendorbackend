// tests/vendor-perf-dispatch-sla.test.ts
//
// Phase 1.5: dispatch SLA math (pure, DB-free). promisedDispatchAt is
// order creation + the vendor's handlingDays BUSINESS days in Asia/Dhaka,
// skipping the configured weekend days (Friday by default).
//   npx tsx --test tests/vendor-perf-dispatch-sla.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DHAKA_OFFSET_MS,
  WEEKEND_DAYS,
  addBusinessDays,
  dhakaWeekday,
  promisedDispatchAt,
} from "../src/modules/vendor-performance/dispatch-sla.ts";

const iso = (d: Date) => d.toISOString();

test("weekend config is Friday only and the offset is UTC+6", () => {
  assert.deepEqual([...WEEKEND_DAYS], [5]);
  assert.equal(DHAKA_OFFSET_MS, 6 * 60 * 60 * 1000);
});

test("dhakaWeekday reads the day in Asia/Dhaka, not UTC", () => {
  // 2026-11-12 is a Thursday in UTC. At 19:00Z it is already Friday 01:00 in Dhaka.
  assert.equal(dhakaWeekday(new Date("2026-11-12T10:00:00.000Z")), 4);
  assert.equal(dhakaWeekday(new Date("2026-11-12T19:00:00.000Z")), 5);
});

test("one business day from Thursday skips Friday and lands on Saturday", () => {
  const start = new Date("2026-11-12T04:00:00.000Z"); // Thu 10:00 Dhaka
  assert.equal(iso(addBusinessDays(start, 1)), "2026-11-14T04:00:00.000Z");
});

test("two business days from Wednesday skip Friday only", () => {
  const start = new Date("2026-11-11T04:00:00.000Z"); // Wed 10:00 Dhaka
  assert.equal(iso(addBusinessDays(start, 2)), "2026-11-14T04:00:00.000Z");
});

test("Sunday plus one business day is Monday (Friday is behind, not ahead)", () => {
  const start = new Date("2026-11-15T04:00:00.000Z"); // Sun 10:00 Dhaka
  assert.equal(iso(addBusinessDays(start, 1)), "2026-11-16T04:00:00.000Z");
});

test("zero business days keeps the exact same instant", () => {
  const start = new Date("2026-11-13T04:00:00.000Z"); // Friday
  const result = addBusinessDays(start, 0);
  assert.equal(result.getTime(), start.getTime());
  assert.notEqual(result, start);
});

test("negative and fractional day counts are clamped / floored", () => {
  const start = new Date("2026-11-12T04:00:00.000Z"); // Thu
  assert.equal(iso(addBusinessDays(start, -3)), iso(start));
  // 1.9 floors to 1 → Saturday, same as the single-day case.
  assert.equal(iso(addBusinessDays(start, 1.9)), "2026-11-14T04:00:00.000Z");
});

test("time of day is preserved", () => {
  const start = new Date("2026-11-11T21:30:45.123Z"); // Thu 03:30 Dhaka
  assert.equal(iso(addBusinessDays(start, 1)), "2026-11-13T21:30:45.123Z");
});

test("the Dhaka boundary decides the weekend, not the UTC date", () => {
  // Thu 19:00Z == Dhaka Friday 01:00, so the first day is skipped.
  const start = new Date("2026-11-12T19:00:00.000Z");
  assert.equal(iso(addBusinessDays(start, 1)), "2026-11-13T19:00:00.000Z");
});

test("custom weekend days are honoured", () => {
  const start = new Date("2026-11-12T04:00:00.000Z"); // Thu
  // Friday + Saturday off → next business day is Sunday.
  assert.equal(iso(addBusinessDays(start, 1, [5, 6])), "2026-11-15T04:00:00.000Z");
});

test("promisedDispatchAt is creation + handlingDays business days", () => {
  const created = new Date("2026-11-12T04:00:00.000Z"); // Thu
  assert.equal(iso(promisedDispatchAt(created, 0)), iso(created));
  assert.equal(iso(promisedDispatchAt(created, 1)), "2026-11-14T04:00:00.000Z");
  assert.equal(iso(promisedDispatchAt(created, 2)), "2026-11-15T04:00:00.000Z");
  assert.equal(iso(promisedDispatchAt(created, 3)), "2026-11-16T04:00:00.000Z");
  assert.equal(
    iso(promisedDispatchAt(created, 2, [5, 6])),
    "2026-11-16T04:00:00.000Z",
  );
});
