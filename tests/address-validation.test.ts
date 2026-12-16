// tests/address-validation.test.ts
// Courier-bookable address completeness: the composed street address must be
// 10-220 chars (Pathao recipient_address contract) at save time, not booking.
process.env.REDIS_HOST = process.env.REDIS_HOST ?? "127.0.0.1";
process.env.REDIS_PORT = process.env.REDIS_PORT ?? "6379";
process.env.REDIS_PASSWORD = process.env.REDIS_PASSWORD ?? "test-only";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composedAddressText,
  assertAddressComplete,
} from "../src/services/user-address.service.ts";

test("composedAddressText joins non-empty parts with commas", () => {
  assert.equal(
    composedAddressText({ addressLine1: "House 12", addressLine2: "Road 5", landmark: "near school" }),
    "House 12, Road 5, near school",
  );
  assert.equal(composedAddressText({ addressLine1: "  Gulshan  ", addressLine2: "", landmark: null }), "Gulshan");
});

test("rejects the observed 'dhaka'-only snapshot", () => {
  assert.throws(() => assertAddressComplete({ addressLine1: "dhaka" }), /10-220/);
});

test("rejects too-short combined text even when fields are split", () => {
  assert.throws(
    () => assertAddressComplete({ addressLine1: "H", addressLine2: "1", landmark: "x" }),
    /10-220/,
  );
});

test("accepts a normal BD address", () => {
  assert.doesNotThrow(() =>
    assertAddressComplete({ addressLine1: "House 12, Road 5", addressLine2: "Gulshan 1", landmark: "Beside ABC school" }),
  );
});

test("accepts a long-but-valid address and rejects >220", () => {
  const ok = "A".repeat(220);
  assert.doesNotThrow(() => assertAddressComplete({ addressLine1: ok }));
  assert.throws(() => assertAddressComplete({ addressLine1: "A".repeat(221) }), /10-220/);
});
