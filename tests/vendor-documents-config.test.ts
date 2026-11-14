// tests/vendor-documents-config.test.ts
//
// Phase 1.5: the vendor document type table is the single source of truth
// for which documents need an expiry date and which are required for a given
// vendor. Pure, DB-free.
//   npx tsx --test tests/vendor-documents-config.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DOCUMENT_EXPIRY_REQUIRED_TYPES,
  VENDOR_DOCUMENT_TYPES,
  documentRequiresExpiry,
  parseOptionalDate,
  requiredDocumentTypes,
  vendorDocumentTypeConfig,
} from "../src/constants/vendor-documents.ts";

const ALL_TYPES = [
  "NATIONAL_ID_FRONT",
  "NATIONAL_ID_BACK",
  "PASSPORT_FRONT",
  "PASSPORT_BACK",
  "TRADE_LICENSE",
  "RJSC_REGISTRATION",
  "TIN_CERTIFICATE",
  "VAT_CERTIFICATE",
  "OTHER",
] as const;

test("every document type has a config with a non-empty label and positive weight", () => {
  assert.deepEqual(Object.keys(VENDOR_DOCUMENT_TYPES).sort(), [...ALL_TYPES].sort());
  for (const type of ALL_TYPES) {
    const cfg = VENDOR_DOCUMENT_TYPES[type];
    assert.ok(cfg.label.trim().length > 0, `${type} label`);
    assert.ok(cfg.weight > 0, `${type} weight`);
  }
});

test("only Trade License and VAT certificate require an expiry date", () => {
  assert.deepEqual([...DOCUMENT_EXPIRY_REQUIRED_TYPES].sort(), [
    "TRADE_LICENSE",
    "VAT_CERTIFICATE",
  ]);
  assert.equal(documentRequiresExpiry("TRADE_LICENSE"), true);
  assert.equal(documentRequiresExpiry("VAT_CERTIFICATE"), true);
  assert.equal(documentRequiresExpiry("TIN_CERTIFICATE"), false);
  assert.equal(documentRequiresExpiry("NATIONAL_ID_FRONT"), false);
  assert.equal(documentRequiresExpiry("NOT_A_TYPE"), false);
});

test("required documents for an individual vendor are the two ID sides", () => {
  assert.deepEqual(requiredDocumentTypes({ accountType: "INDIVIDUAL" }).sort(), [
    "NATIONAL_ID_BACK",
    "NATIONAL_ID_FRONT",
  ]);
  // Missing/unknown context behaves like a non-business vendor.
  assert.deepEqual(requiredDocumentTypes({}).sort(), [
    "NATIONAL_ID_BACK",
    "NATIONAL_ID_FRONT",
  ]);
});

test("business vendors must also keep a Trade License and TIN", () => {
  assert.deepEqual(requiredDocumentTypes({ accountType: "BUSINESS" }).sort(), [
    "NATIONAL_ID_BACK",
    "NATIONAL_ID_FRONT",
    "TIN_CERTIFICATE",
    "TRADE_LICENSE",
  ]);
});

test("VAT certificate is required only for VAT-registered vendors", () => {
  const business = requiredDocumentTypes({ accountType: "BUSINESS", vatRegistered: false });
  assert.equal(business.includes("VAT_CERTIFICATE"), false);

  const vatBusiness = requiredDocumentTypes({ accountType: "BUSINESS", vatRegistered: true });
  assert.equal(vatBusiness.includes("VAT_CERTIFICATE"), true);

  // The requirement keys on vatRegistered, not on account type.
  const vatIndividual = requiredDocumentTypes({ accountType: "INDIVIDUAL", vatRegistered: true });
  assert.equal(vatIndividual.includes("VAT_CERTIFICATE"), true);
});

test("optional document types are never required", () => {
  for (const ctx of [
    { accountType: "INDIVIDUAL" },
    { accountType: "BUSINESS" },
    { accountType: "BUSINESS", vatRegistered: true },
  ]) {
    const required = requiredDocumentTypes(ctx);
    for (const type of ["PASSPORT_FRONT", "PASSPORT_BACK", "RJSC_REGISTRATION", "OTHER"] as const) {
      assert.equal(required.includes(type), false, `${type} for ${JSON.stringify(ctx)}`);
    }
  }
});

test("vendorDocumentTypeConfig returns null for unknown types", () => {
  assert.equal(vendorDocumentTypeConfig("NATIONAL_ID_FRONT")?.label, "National ID (front)");
  assert.equal(vendorDocumentTypeConfig("NOT_A_TYPE"), null);
});

test("parseOptionalDate distinguishes undefined, cleared and parsed values", () => {
  assert.equal(parseOptionalDate(undefined), undefined);
  assert.equal(parseOptionalDate(null), null);
  assert.equal(parseOptionalDate(""), null);
  const parsed = parseOptionalDate("2027-01-31");
  assert.ok(parsed instanceof Date);
  assert.equal(parsed!.toISOString().slice(0, 10), "2027-01-31");
});

test("parseOptionalDate rejects an unparseable value with a 400", () => {
  assert.throws(
    () => parseOptionalDate("not-a-date"),
    (err: any) => err.statusCode === 400,
  );
});
