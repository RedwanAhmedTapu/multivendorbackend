// tests/courier-mapping-matcher.test.ts
//
// Pure matcher rules for provider locations → FinixMart master thanas:
//   - normalization and alias table
//   - AUTO requires exact normalized name AND matching parent district
//   - a name-only match outside the parent district is NEEDS_REVIEW, never AUTO
//   - aliases (Chittagong/Chattogram, Comilla/Cumilla, …) are NEEDS_REVIEW
//   - Pathao ZONE rows are the mapping units; AREA rows only supply the
//     representative booking id, memberCount and capabilities
//   - an area name is never compared to a master thana name
//   - RedX THANA rows stay flat units of their own
//
// DB-free. Run with:
//   npx tsx --test tests/courier-mapping-matcher.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aliasEqual,
  buildProviderUnits,
  decideMatch,
  normalizeName,
  summaryOf,
  type MasterThana,
  type ProviderUnitSource,
} from "../src/modules/courier/mapping/matcher.ts";

const master = (
  id: string,
  name: string,
  parentDistrictName: string,
): MasterThana => ({
  id,
  name,
  parentDistrictName,
  parentDistrictId: `dis-${parentDistrictName}`,
  externalCode: "SEED-BD-DMP-TEST",
});

/** A Pathao ZONE row — the mapping unit. */
const zoneRow = (over: Partial<ProviderUnitSource> = {}): ProviderUnitSource => ({
  externalId: "zone:9",
  externalParentId: "1",
  level: "ZONE",
  name: "Gulshan",
  cityExternalId: "1",
  cityName: "Dhaka",
  zoneExternalId: "9",
  zoneName: "Gulshan",
  ...over,
});

/** A Pathao AREA row — booking id + capabilities only. */
const areaRow = (over: Partial<ProviderUnitSource> = {}): ProviderUnitSource => ({
  externalId: "101",
  externalParentId: "9",
  level: "AREA",
  name: "Gulshan 1",
  cityExternalId: "1",
  cityName: "Dhaka",
  zoneExternalId: "9",
  zoneName: "Gulshan",
  areaExternalId: "101",
  areaName: "Gulshan 1",
  ...over,
});

/** A RedX-style flat THANA row (no zone concept). */
const thanaRow = (over: Partial<ProviderUnitSource> = {}): ProviderUnitSource => ({
  externalId: "1",
  level: "THANA",
  name: "Gulshan",
  cityName: "Dhaka",
  ...over,
});

test("normalizeName strips punctuation, diacritics and collapses whitespace", () => {
  assert.equal(normalizeName("Dhaka  Cantt."), "dhaka cantt");
  assert.equal(normalizeName("Cox's Bazar"), "coxs bazar");
  assert.equal(normalizeName("Tējgaon"), "tejgaon");
  assert.equal(normalizeName("Tejgaon & Industrial Area"), "tejgaon and industrial area");
  assert.equal(normalizeName(null), "");
});

test("aliasEqual pairs documented transliteration variants only", () => {
  assert.ok(aliasEqual("Chittagong", "Chattogram"));
  assert.ok(aliasEqual("Comilla", "Cumilla"));
  assert.ok(aliasEqual("Barisal", "Barishal"));
  assert.ok(aliasEqual("Bogra", "Bogura"));
  assert.ok(aliasEqual("Jessore", "Jashore"));
  assert.ok(aliasEqual("Cox's Bazar", "Coxs Bazar"));
  assert.ok(aliasEqual("Dhaka Cantt.", "Dhaka Cantonment"));
  assert.ok(!aliasEqual("Mirpur", "Mirpur"));
  assert.ok(!aliasEqual("Gulshan", "Banani"));
});

test("exact zone name + matching parent district is AUTO", () => {
  const units = buildProviderUnits([
    zoneRow(),
    areaRow({ externalId: "101", areaName: "Gulshan 1", name: "Gulshan 1" }),
  ]);
  assert.equal(units.length, 1);
  assert.equal(units[0].areaId, "101", "the booking id comes from the zone's area rows");
  const decision = decideMatch(units[0], [master("m-gul", "Gulshan", "Dhaka")]);
  assert.equal(decision.status, "AUTO");
  assert.equal(decision.method, "EXACT");
  assert.equal(decision.masterLocationId, "m-gul");
});

test("same name outside the parent district is NEEDS_REVIEW, never AUTO", () => {
  // Pathao serves Mirpur in Dhaka; the only master Mirpur is the Kushtia upazila.
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:12", zoneExternalId: "12", name: "Mirpur", zoneName: "Mirpur" }),
    areaRow({ externalId: "202", zoneExternalId: "12", zoneName: "Mirpur", areaName: "Mirpur 1", name: "Mirpur 1" }),
  ]);
  const decision = decideMatch(units[0], [master("m-mir-kushtia", "Mirpur", "Kushtia")]);
  assert.equal(decision.status, "NEEDS_REVIEW");
  assert.equal(decision.masterLocationId, null);
  assert.match(decision.reason, /outside parent district/);
});

test("zone without parent district context is NEEDS_REVIEW", () => {
  const units = buildProviderUnits([
    zoneRow({ cityExternalId: null, cityName: null }),
    areaRow({ cityExternalId: null, cityName: null }),
  ]);
  assert.equal(units[0].cityName, null, "no area may lend a city name to the zone");
  const decision = decideMatch(units[0], [master("m-gul", "Gulshan", "Dhaka")]);
  assert.equal(decision.status, "NEEDS_REVIEW");
});

test("two master matches inside the same parent are ambiguous", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:12", zoneExternalId: "12", name: "Mirpur", zoneName: "Mirpur" }),
    areaRow({ externalId: "404", zoneExternalId: "12", zoneName: "Mirpur", areaName: "Mirpur 1", name: "Mirpur 1" }),
  ]);
  const decision = decideMatch(units[0], [
    master("m-a", "Mirpur", "Dhaka"),
    master("m-b", "Mirpur", "Dhaka"),
  ]);
  assert.equal(decision.status, "NEEDS_REVIEW");
  assert.equal(decision.candidates.length, 2);
});

test("an alias spelling is NEEDS_REVIEW and never auto-saved", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:50", zoneExternalId: "50", name: "Chittagong", zoneName: "Chittagong", cityName: "Chittagong" }),
    areaRow({ externalId: "505", zoneExternalId: "50", zoneName: "Chittagong", areaName: "Chittagong", name: "Chittagong", cityName: "Chittagong" }),
  ]);
  const decision = decideMatch(units[0], [master("m-ctg", "Chattogram", "Chattogram")]);
  assert.equal(decision.status, "NEEDS_REVIEW");
  assert.equal(decision.method, "ALIAS");
  assert.equal(decision.masterLocationId, null);
  assert.equal(decision.candidates[0]?.id, "m-ctg");
});

test("no name candidate at all is UNMATCHED with no candidates", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:60", zoneExternalId: "60", name: "Atlantis", zoneName: "Atlantis" }),
    areaRow({ externalId: "606", zoneExternalId: "60", zoneName: "Atlantis", areaName: "Atlantis", name: "Atlantis" }),
  ]);
  const decision = decideMatch(units[0], [master("m-gul", "Gulshan", "Dhaka")]);
  assert.equal(decision.status, "UNMATCHED");
  assert.equal(decision.candidates.length, 0);
});

test("a zone with no zone name is NEEDS_REVIEW and an area name never rescues it", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:30", zoneExternalId: "30", name: "", zoneName: null }),
    // The area is literally named after a real master thana.
    areaRow({ externalId: "301", zoneExternalId: "30", zoneName: null, areaName: "Gulshan", name: "Gulshan" }),
  ]);
  assert.equal(units.length, 1);
  assert.equal(units[0].name, "");
  assert.equal(units[0].areaId, "301", "the booking id still comes from the area");

  const decision = decideMatch(units[0], [master("m-gul", "Gulshan", "Dhaka")]);
  assert.equal(decision.status, "NEEDS_REVIEW");
  assert.equal(decision.masterLocationId, null);
  assert.equal(decision.candidates.length, 0);
  assert.match(decision.reason, /no zone name/);
});

test("AREA rows without their ZONE row never become units", () => {
  const units = buildProviderUnits([
    areaRow({ externalId: "401", zoneExternalId: "40" }),
    areaRow({ externalId: "402", zoneExternalId: "40" }),
  ]);
  assert.equal(units.length, 0);
});

test("a zone with no area rows is NEEDS_REVIEW (not bookable)", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:50", zoneExternalId: "50", name: "Gulshan", zoneName: "Gulshan" }),
  ]);
  assert.equal(units.length, 1);
  assert.equal(units[0].areaId, "");
  assert.equal(units[0].memberCount, 0);

  const decision = decideMatch(units[0], [master("m-gul", "Gulshan", "Dhaka")]);
  assert.equal(decision.status, "NEEDS_REVIEW");
  assert.equal(decision.masterLocationId, null);
  assert.match(decision.reason, /no bookable area/);
});

test("legacy THANA rows carrying a zone id are ignored until resynced", () => {
  const units = buildProviderUnits([
    thanaRow({ externalId: "12", zoneExternalId: "7", name: "Gulshan 1" }),
    thanaRow({ externalId: "11", zoneExternalId: "7", name: "Gulshan" }),
  ]);
  assert.equal(units.length, 0);
});

test("zone grouping picks the area whose name equals the zone name", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:7", zoneExternalId: "7", name: "Gulshan", zoneName: "Gulshan" }),
    areaRow({ externalId: "12", zoneExternalId: "7", zoneName: "Gulshan", areaName: "Gulshan 1", name: "Gulshan 1" }),
    areaRow({ externalId: "11", zoneExternalId: "7", zoneName: "Gulshan", areaName: "Gulshan", name: "Gulshan" }),
    areaRow({ externalId: "13", zoneExternalId: "7", zoneName: "Gulshan", areaName: "Gulshan 2", name: "Gulshan 2" }),
  ]);
  assert.equal(units.length, 1);
  assert.equal(units[0].areaId, "11");
  assert.equal(units[0].representative, true);
  assert.equal(units[0].memberCount, 3);
});

test("representative falls back to the lowest numeric area id", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:8", zoneExternalId: "8", name: "Banani", zoneName: "Banani" }),
    areaRow({ externalId: "20", zoneExternalId: "8", zoneName: "Banani", areaName: "Banani Model Town", name: "Banani Model Town" }),
    areaRow({ externalId: "9", zoneExternalId: "8", zoneName: "Banani", areaName: "Banani DOHS", name: "Banani DOHS" }),
    areaRow({ externalId: "15", zoneExternalId: "8", zoneName: "Banani", areaName: "Banani Block A", name: "Banani Block A" }),
  ]);
  assert.equal(units[0].areaId, "9");
});

test("RedX thana rows without a zone id are one unit each", () => {
  const units = buildProviderUnits([
    thanaRow({ externalId: "r1", name: "Gulshan" }),
    thanaRow({ externalId: "r2", name: "Banani" }),
  ]);
  assert.equal(units.length, 2);
  assert.equal(units[0].areaId, "r1");
  assert.equal(units[0].representative, false);
});

test("non-ZONE/THANA/AREA rows never become mapping units", () => {
  const units = buildProviderUnits([
    thanaRow({ externalId: "d1", level: "DISTRICT", name: "Dhaka" }),
    thanaRow({ externalId: "g1", level: "DIVISION", name: "Dhaka" }),
    thanaRow({ externalId: "u1", level: "UNION", name: "Some Union" }),
  ]);
  assert.equal(units.length, 0);
});

test("zone availability is true if any member area offers it", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:4", zoneExternalId: "4", name: "Uttara", zoneName: "Uttara" }),
    areaRow({ externalId: "1", zoneExternalId: "4", zoneName: "Uttara", areaName: "Uttara 1", name: "Uttara 1", homeDeliveryAvailable: false, pickupAvailable: false }),
    areaRow({ externalId: "2", zoneExternalId: "4", zoneName: "Uttara", areaName: "Uttara 2", name: "Uttara 2", homeDeliveryAvailable: true, pickupAvailable: true }),
  ]);
  assert.equal(units[0].homeDeliveryAvailable, true);
  assert.equal(units[0].pickupAvailable, true);
});

test("legacy duplicate rows are not candidates; the seeded row wins", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:6", zoneExternalId: "6", name: "Gulshan", zoneName: "Gulshan" }),
    areaRow({ externalId: "707", zoneExternalId: "6", zoneName: "Gulshan", areaName: "Gulshan", name: "Gulshan" }),
  ]);
  const decision = decideMatch(units[0], [
    { ...master("m-legacy", "Gulshan", "Dhaka"), externalCode: "GUL" },
    master("m-seeded", "Gulshan", "Dhaka"),
  ]);
  assert.equal(decision.status, "AUTO");
  assert.equal(decision.masterLocationId, "m-seeded");
  assert.equal(decision.candidates.length, 1);
});

test("a name that exists only in legacy rows is UNMATCHED, not matched", () => {
  const units = buildProviderUnits([
    zoneRow({ externalId: "zone:6", zoneExternalId: "6", name: "Gulshan", zoneName: "Gulshan" }),
    areaRow({ externalId: "808", zoneExternalId: "6", zoneName: "Gulshan", areaName: "Gulshan", name: "Gulshan" }),
  ]);
  const decision = decideMatch(units[0], [
    { ...master("m-legacy", "Gulshan", "Dhaka"), externalCode: "GUL" },
  ]);
  assert.equal(decision.status, "UNMATCHED");
  assert.equal(decision.candidates.length, 0);
});

test("summaryOf counts each decision status", () => {
  const stats = summaryOf([
    { decision: { status: "AUTO", method: "EXACT", reason: "", masterLocationId: "x", candidates: [] } },
    { decision: { status: "NEEDS_REVIEW", method: "ALIAS", reason: "", masterLocationId: null, candidates: [] } },
    { decision: { status: "UNMATCHED", method: "NONE", reason: "", masterLocationId: null, candidates: [] } },
    { decision: { status: "ALREADY_MAPPED", method: "NONE", reason: "", masterLocationId: "y", candidates: [] } },
  ]);
  assert.deepEqual(stats, { total: 4, auto: 1, needsReview: 1, unmatched: 1, alreadyMapped: 1 });
});
