// tests/vendor-perf-kyc.test.ts
//
// Phase 2: pure KYC rules (expiry windows, EXPIRY_UNKNOWN credit, grace-based
// restriction and its automatic clearing). DB-free.
//   npx tsx --test tests/vendor-perf-kyc.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  daysUntilExpiry,
  documentState,
  expiryNoticeWindow,
  kycStatus,
  kycValidWeightPct,
  shouldRestrictKyc,
  type KycConfig,
  type KycDocumentLike,
} from "../src/modules/vendor-performance/kyc.ts";

const NOW = new Date("2026-11-14T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const config: KycConfig = { graceDays: 7, noticeWindows: [30, 15, 7] };
const BUSINESS = { accountType: "BUSINESS", vatRegistered: false };
const BUSINESS_VAT = { accountType: "BUSINESS", vatRegistered: true };
const INDIVIDUAL = { accountType: "INDIVIDUAL" };

const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const idDocs: KycDocumentLike[] = [
  { type: "NATIONAL_ID_FRONT", status: "APPROVED", expiresAt: null },
  { type: "NATIONAL_ID_BACK", status: "APPROVED", expiresAt: null },
];

const doc = (overrides: Partial<KycDocumentLike> & { type: string }): KycDocumentLike => ({
  status: "APPROVED",
  expiresAt: null,
  ...overrides,
});

// ── reminder windows ───────────────────────────────────────────────────────

test("daysUntilExpiry is whole days and negative when expired", () => {
  assert.equal(daysUntilExpiry(at(5), NOW), 5);
  assert.equal(daysUntilExpiry(at(-1), NOW), -1);
});

test("reminder windows are crossed once at 30, 15 and 7 days", () => {
  assert.equal(expiryNoticeWindow(31, config.noticeWindows), null);
  assert.equal(expiryNoticeWindow(30, config.noticeWindows), 30);
  assert.equal(expiryNoticeWindow(29, config.noticeWindows), 30);
  assert.equal(expiryNoticeWindow(15, config.noticeWindows), 15);
  assert.equal(expiryNoticeWindow(14, config.noticeWindows), 15);
  assert.equal(expiryNoticeWindow(7, config.noticeWindows), 7);
  assert.equal(expiryNoticeWindow(0, config.noticeWindows), 7);
  assert.equal(expiryNoticeWindow(-1, config.noticeWindows), null);
});

// ── document state ─────────────────────────────────────────────────────────

test("documentState distinguishes valid, expiring, unknown and expired", () => {
  assert.equal(documentState(doc({ type: "TRADE_LICENSE", expiresAt: at(60) }), NOW, 30), "VALID");
  assert.equal(documentState(doc({ type: "TRADE_LICENSE", expiresAt: at(20) }), NOW, 30), "EXPIRING_SOON");
  assert.equal(documentState(doc({ type: "TRADE_LICENSE" }), NOW, 30), "EXPIRY_UNKNOWN");
  assert.equal(documentState(doc({ type: "TRADE_LICENSE", expiresAt: at(-1) }), NOW, 30), "EXPIRED");
});

test("documents that never need an expiry are valid without one", () => {
  assert.equal(documentState(doc({ type: "NATIONAL_ID_FRONT" }), NOW, 30), "VALID");
  assert.equal(documentState(doc({ type: "TIN_CERTIFICATE" }), NOW, 30), "VALID");
});

test("unapproved documents never count, even past expiry", () => {
  assert.equal(documentState(doc({ type: "TRADE_LICENSE", status: "PENDING" }), NOW, 30), "MISSING");
  assert.equal(
    documentState(doc({ type: "TRADE_LICENSE", status: "PENDING", expiresAt: at(-5) }), NOW, 30),
    "MISSING",
  );
  assert.equal(documentState(doc({ type: "TRADE_LICENSE", status: "REJECTED" }), NOW, 30), "REJECTED");
});

// ── compliance weight ──────────────────────────────────────────────────────

test("a business vendor with all required documents on file scores 100", () => {
  const docs = [
    ...idDocs,
    doc({ type: "TRADE_LICENSE", expiresAt: at(60) }),
    doc({ type: "TIN_CERTIFICATE" }),
  ];
  assert.equal(kycValidWeightPct(docs, BUSINESS, NOW, config), 100);
});

test("EXPIRY_UNKNOWN earns half credit", () => {
  const docs = [...idDocs, doc({ type: "TRADE_LICENSE" }), doc({ type: "TIN_CERTIFICATE" })];
  // IDs (1+1) + TIN (1) + Trade License (0.5) = 3.5 of 4
  assert.equal(kycValidWeightPct(docs, BUSINESS, NOW, config), 87.5);
});

test("an expired required document earns zero and VAT counts only when registered", () => {
  const docs = [
    ...idDocs,
    doc({ type: "TRADE_LICENSE", expiresAt: at(60) }),
    doc({ type: "TIN_CERTIFICATE" }),
    doc({ type: "VAT_CERTIFICATE", expiresAt: at(-2) }),
  ];
  // Not VAT-registered: the VAT document is ignored.
  assert.equal(kycValidWeightPct(docs, BUSINESS, NOW, config), 100);
  // VAT-registered: 4 valid of 5 required.
  assert.equal(kycValidWeightPct(docs, BUSINESS_VAT, NOW, config), 80);
});

test("an individual vendor only needs the two IDs", () => {
  assert.equal(kycValidWeightPct(idDocs, INDIVIDUAL, NOW, config), 100);
  assert.equal(kycValidWeightPct([idDocs[0]], INDIVIDUAL, NOW, config), 50);
});

// ── restriction ────────────────────────────────────────────────────────────

test("a required document restricts only after expiry + grace", () => {
  const withinGrace = [
    ...idDocs,
    doc({ type: "TRADE_LICENSE", expiresAt: at(-6) }),
    doc({ type: "TIN_CERTIFICATE" }),
  ];
  const pastGrace = [
    ...idDocs,
    doc({ type: "TRADE_LICENSE", expiresAt: at(-8) }),
    doc({ type: "TIN_CERTIFICATE" }),
  ];
  assert.equal(shouldRestrictKyc(withinGrace, BUSINESS, NOW, config), false);
  assert.equal(shouldRestrictKyc(pastGrace, BUSINESS, NOW, config), true);
});

test("EXPIRY_UNKNOWN and missing documents never restrict", () => {
  assert.equal(
    shouldRestrictKyc(
      [...idDocs, doc({ type: "TRADE_LICENSE" }), doc({ type: "TIN_CERTIFICATE" })],
      BUSINESS,
      NOW,
      config,
    ),
    false,
  );
  assert.equal(shouldRestrictKyc(idDocs, BUSINESS, NOW, config), false);
});

test("a renewed valid document clears the restriction condition", () => {
  const docs = [
    ...idDocs,
    doc({ type: "TRADE_LICENSE", expiresAt: at(-30), createdAt: at(-90) }),
    doc({ type: "TRADE_LICENSE", expiresAt: at(60), createdAt: at(-1) }),
    doc({ type: "TIN_CERTIFICATE" }),
  ];
  assert.equal(shouldRestrictKyc(docs, BUSINESS, NOW, config), false);
});

test("an individual vendor is never restricted by non-required documents", () => {
  const docs = [...idDocs, doc({ type: "TRADE_LICENSE", expiresAt: at(-30) })];
  assert.equal(shouldRestrictKyc(docs, INDIVIDUAL, NOW, config), false);
});

// ── headline status ────────────────────────────────────────────────────────

test("kycStatus prioritises restriction, then missing, unknown and expiring", () => {
  assert.equal(
    kycStatus(
      [...idDocs, doc({ type: "TRADE_LICENSE", expiresAt: at(-30) }), doc({ type: "TIN_CERTIFICATE" })],
      BUSINESS,
      NOW,
      config,
    ),
    "EXPIRED",
  );
  assert.equal(kycStatus(idDocs, BUSINESS, NOW, config), "MISSING");
  assert.equal(
    kycStatus([...idDocs, doc({ type: "TRADE_LICENSE" }), doc({ type: "TIN_CERTIFICATE" })], BUSINESS, NOW, config),
    "EXPIRY_UNKNOWN",
  );
  assert.equal(
    kycStatus(
      [...idDocs, doc({ type: "TRADE_LICENSE", expiresAt: at(10) }), doc({ type: "TIN_CERTIFICATE" })],
      BUSINESS,
      NOW,
      config,
    ),
    "EXPIRING_SOON",
  );
  assert.equal(
    kycStatus(
      [...idDocs, doc({ type: "TRADE_LICENSE", expiresAt: at(60) }), doc({ type: "TIN_CERTIFICATE" })],
      BUSINESS,
      NOW,
      config,
    ),
    "VALID",
  );
});
