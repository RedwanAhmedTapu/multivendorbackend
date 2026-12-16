// tests/ad-campaign-migrations.test.ts
//
// Static guarantees for the advertisement + campaign-checkout migrations —
// the same style as agent-migration.test.ts: the SQL is the contract until an
// isolated database replay is possible.
//   npx tsx --test tests/ad-campaign-migrations.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name: string) =>
  readFileSync(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--[^\n]*/g, "");

const phase1 = strip(read("20261214000000_advertisement_system_phase1"));
const settlement = strip(read("20261214010000_ad_payment_settlement"));
const stock = strip(read("20261214020000_campaign_checkout_stock"));

// ── phase 1: ad system foundation ─────────────────────────────────────────

test("phase1: additive only — no DROP of objects, no destructive statements", () => {
  // DROP NOT NULL is allowed (productId must become nullable); the ONE
  // allowed DROP is the ad_daily_stats unique swap to targetKey — it is a
  // unique INDEX (not a table constraint) on the real DB, so the migration
  // uses DROP INDEX (asserted separately below). Dropping tables/columns or
  // deleting data is never allowed.
  const withoutStatsSwap = phase1.replace(
    /DROP INDEX "ad_daily_stats_adCampaignId_productId_date_key";/,
    "",
  );
  assert.doesNotMatch(withoutStatsSwap, /\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|TYPE|SCHEMA)\b/i);
  assert.match(phase1, /DROP INDEX "ad_daily_stats_adCampaignId_productId_date_key"[\s\S]*CREATE UNIQUE INDEX "ad_daily_stats_adCampaignId_targetKey_date_key"/);
  assert.doesNotMatch(phase1, /\bTRUNCATE\b/i);
  assert.doesNotMatch(phase1, /\bDELETE\s+FROM\b/i);
});

test("phase1: creates the new ad tables", () => {
  for (const t of ["ad_packages", "ad_placement_configs", "ad_purchase_payments"]) {
    assert.ok(phase1.includes(`CREATE TABLE "${t}"`), `${t} created`);
  }
});

test("phase1: extends AdCampaignStatus without removing values", () => {
  for (const s of ["PENDING_REVIEW", "REJECTED", "PAYMENT_PENDING", "SUSPENDED"]) {
    assert.ok(phase1.includes(`'${s}'`), `${s} added`);
  }
  assert.match(phase1, /ALTER TYPE "AdCampaignStatus" ADD VALUE IF NOT EXISTS/);
});

test("phase1: ad_daily_stats uniqueness moves to targetKey (nullable productId safe)", () => {
  assert.match(phase1, /ad_daily_stats/);
  assert.match(phase1, /targetKey/);
  // productId must be nullable for STORE/BANNER ads.
  assert.match(phase1, /ALTER TABLE "ad_daily_stats"\s+ALTER COLUMN "productId" DROP NOT NULL/i);
});

// ── settlement: gateway fields on both payment intents ────────────────────

test("settlement: both payment tables get tranId + provider + verification columns", () => {
  for (const col of ["tranId", "paymentProviderId", "gatewayRef", "verification", "failureReason", "verifiedAt", "appliedAt", "initiatedByUserId", "currency"]) {
    const topupHits = settlement.match(new RegExp(`"${col}"`, "g")) ?? [];
    assert.ok(topupHits.length >= 2, `${col} added to both tables`);
  }
});

test("settlement: tranId is unique per table (callback lookup key), nullable for pending intents", () => {
  assert.match(settlement, /CREATE UNIQUE INDEX "ad_topup_payments_tranId_key"/);
  assert.match(settlement, /CREATE UNIQUE INDEX "ad_purchase_payments_tranId_key"/);
  assert.match(settlement, /ADD COLUMN "tranId" TEXT,/);
});

test("settlement: additive only", () => {
  assert.doesNotMatch(settlement, /\bDROP\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

// ── campaign checkout stock ───────────────────────────────────────────────

test("stock: soldQuantity + programme priority + order-item link, all additive", () => {
  assert.match(stock, /ALTER TABLE "campaign_registrations"\s+ADD COLUMN "soldQuantity" INTEGER NOT NULL DEFAULT 0/);
  assert.match(stock, /ALTER TABLE "marketing_campaigns"\s+ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0/);
  assert.match(stock, /ALTER TABLE "order_items"\s+ADD COLUMN "campaignRegistrationId" TEXT/);
  assert.doesNotMatch(stock, /\bDROP\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i);
});

test("stock: order_items link is indexed for cancel/restore lookups", () => {
  assert.match(stock, /CREATE INDEX "order_items_campaignRegistrationId_idx"/);
});
