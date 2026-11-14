// tests/order-cancel.test.ts
//
// Phase 1.5: admin cancellation reasons are a closed category set plus an
// optional free-text note. Pure, DB-free.
//   npx tsx --test tests/order-cancel.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_CANCEL_CATEGORIES,
  buildCancelReason,
  normalizeAdminCancelCategory,
} from "../src/constants/order-cancel.ts";

test("the category set is exactly the documented one", () => {
  assert.deepEqual([...ADMIN_CANCEL_CATEGORIES], [
    "VENDOR_UNABLE",
    "CUSTOMER_REQUEST",
    "FRAUD",
    "OUT_OF_STOCK",
    "OTHER",
  ]);
});

test("known categories are accepted regardless of case or padding", () => {
  assert.equal(normalizeAdminCancelCategory("FRAUD"), "FRAUD");
  assert.equal(normalizeAdminCancelCategory("fraud"), "FRAUD");
  assert.equal(normalizeAdminCancelCategory("  Vendor_Unable  "), "VENDOR_UNABLE");
  assert.equal(normalizeAdminCancelCategory("customer_request"), "CUSTOMER_REQUEST");
  assert.equal(normalizeAdminCancelCategory("OUT_OF_STOCK"), "OUT_OF_STOCK");
  assert.equal(normalizeAdminCancelCategory("other"), "OTHER");
});

test("missing, empty or unknown categories normalise to null (caller rejects)", () => {
  assert.equal(normalizeAdminCancelCategory(undefined), null);
  assert.equal(normalizeAdminCancelCategory(null), null);
  assert.equal(normalizeAdminCancelCategory(""), null);
  assert.equal(normalizeAdminCancelCategory("   "), null);
  assert.equal(normalizeAdminCancelCategory("LOST_PARCEL"), null);
  assert.equal(normalizeAdminCancelCategory(42), null);
  assert.equal(normalizeAdminCancelCategory({ category: "FRAUD" }), null);
});

test("buildCancelReason stores just the category when no note is given", () => {
  assert.equal(buildCancelReason("FRAUD"), "FRAUD");
  assert.equal(buildCancelReason("OTHER", null), "OTHER");
  assert.equal(buildCancelReason("OTHER", undefined), "OTHER");
  assert.equal(buildCancelReason("OTHER", "   "), "OTHER");
});

test("buildCancelReason prefixes the trimmed note with the category", () => {
  assert.equal(
    buildCancelReason("VENDOR_UNABLE", "  vendor is out of the city  "),
    "VENDOR_UNABLE: vendor is out of the city",
  );
  assert.equal(buildCancelReason("CUSTOMER_REQUEST", "buyer asked"), "CUSTOMER_REQUEST: buyer asked");
});
