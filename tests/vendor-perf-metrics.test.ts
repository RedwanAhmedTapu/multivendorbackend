// tests/vendor-perf-metrics.test.ts
//
// Phase 2: pure metric primitives for the nightly vendor snapshot.
//   npx tsx --test tests/vendor-perf-metrics.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  average,
  averageDelayHours,
  dhakaDayKey,
  dhakaDayStart,
  distinctDayCount,
  growthPct,
  median,
  nullIfBelowSample,
  onTimeFraction,
  periodWindow,
  ratePct,
} from "../src/modules/vendor-performance/metrics.ts";

// 2026-11-14T10:00Z == 16:00 Asia/Dhaka on Saturday 14 November 2026.
const NOW = new Date("2026-11-14T10:00:00.000Z");

test("Dhaka day key and day start use UTC+6", () => {
  assert.equal(dhakaDayKey(NOW), "2026-11-14");
  assert.equal(dhakaDayStart(NOW).toISOString(), "2026-11-13T18:00:00.000Z");
  // 20:00Z is already the next Dhaka day.
  assert.equal(dhakaDayKey(new Date("2026-11-14T20:00:00.000Z")), "2026-11-15");
});

test("periodWindow covers the trailing Dhaka days and the equal previous window", () => {
  const window = periodWindow(NOW, 30);
  assert.equal(window.dayKey, "2026-11-14");
  assert.equal(window.day.toISOString(), "2026-11-13T18:00:00.000Z");
  assert.equal(window.dayDate.toISOString(), "2026-11-14T00:00:00.000Z");
  assert.equal(window.start.toISOString(), "2026-10-15T18:00:00.000Z"); // Oct 16 Dhaka
  assert.equal(window.end.getTime(), NOW.getTime());
  assert.equal(window.previousStart.toISOString(), "2026-09-15T18:00:00.000Z");
  assert.equal(window.previousEnd.getTime(), window.start.getTime());
});

test("addDays keeps the time of day", () => {
  assert.equal(addDays(NOW, 3).toISOString(), "2026-11-17T10:00:00.000Z");
  assert.equal(addDays(NOW, -1).toISOString(), "2026-11-13T10:00:00.000Z");
});

test("median handles empty, odd and even samples", () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("average handles empty and non-empty samples", () => {
  assert.equal(average([]), null);
  assert.equal(average([1, 2, 3]), 2);
});

test("ratePct returns percent values and null without a denominator", () => {
  assert.equal(ratePct(9, 10), 90);
  assert.equal(ratePct(0, 10), 0);
  assert.equal(ratePct(1, 0), null);
  assert.equal(ratePct(1, -5), null);
});

test("growthPct is null when the previous period is zero", () => {
  assert.equal(growthPct(110, 100), 10);
  assert.equal(growthPct(0, 100), -100);
  assert.equal(growthPct(50, 0), null);
});

test("distinctDayCount counts unique Dhaka days", () => {
  assert.equal(distinctDayCount(["2026-11-01", "2026-11-01", "2026-11-02"]), 2);
  assert.equal(distinctDayCount([]), 0);
});

test("onTimeFraction only counts samples with a promise", () => {
  const onTime = { shippedAt: new Date("2026-11-10T10:00:00Z"), promisedAt: new Date("2026-11-10T12:00:00Z") };
  const late = { shippedAt: new Date("2026-11-10T13:00:00Z"), promisedAt: new Date("2026-11-10T12:00:00Z") };
  assert.equal(onTimeFraction([onTime, late]), 0.5);
  assert.equal(onTimeFraction([]), null);
});

test("averageDelayHours is positive when late and negative when early", () => {
  const late = { shippedAt: new Date("2026-11-10T12:00:00Z"), promisedAt: new Date("2026-11-10T10:00:00Z") };
  const early = { shippedAt: new Date("2026-11-10T09:00:00Z"), promisedAt: new Date("2026-11-10T10:00:00Z") };
  assert.equal(averageDelayHours([late, early]), 0.5);
  assert.equal(averageDelayHours([]), null);
});

test("nullIfBelowSample follows the minimum sample rule", () => {
  assert.equal(nullIfBelowSample(90, 9, 10), null);
  assert.equal(nullIfBelowSample(90, 10, 10), 90);
  assert.equal(nullIfBelowSample(null, 20, 10), null);
});
