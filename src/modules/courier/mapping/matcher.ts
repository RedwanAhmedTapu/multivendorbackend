// src/modules/courier/mapping/matcher.ts
//
// Pure matching logic for provider locations → FinixMart master locations.
//
// Decisions (in order):
//   AUTO          — exactly one master THANA whose normalized name and parent
//                   district both equal the provider unit's name/district.
//   NEEDS_REVIEW  — anything less certain: parent mismatch, alias spelling,
//                   several candidates, missing parent context, a unit with no
//                   zone name or no bookable area, or the master location is
//                   already mapped. Never auto-saved.
//   UNMATCHED     — no name candidate at all.
//   ALREADY_MAPPED— the provider unit already has a mapping row (set by the
//                   service before matching).
//
// A unit's name only ever comes from its own level: a Pathao ZONE row. Area
// rows are booking ids and capability data; an area name is never compared to
// a master thana name, even when the zone has no usable name.
//
// The parent-district rule is what stops "Mirpur" (Dhaka) from attaching to the
// Kushtia upazila of the same name.

export interface MasterThana {
  id: string;
  name: string;
  parentDistrictId: string;
  parentDistrictName: string;
  /** Seeded master rows carry a SEED-BD-* code; legacy rows do not. */
  externalCode?: string | null;
}

export interface ProviderUnitSource {
  externalId: string;
  externalParentId?: string | null;
  level: string;
  name: string;
  cityExternalId?: string | null;
  zoneExternalId?: string | null;
  areaExternalId?: string | null;
  cityName?: string | null;
  zoneName?: string | null;
  areaName?: string | null;
  homeDeliveryAvailable?: boolean;
  pickupAvailable?: boolean;
}

/** One mapping unit: a Pathao ZONE row (with its AREA rows) or a RedX THANA row. */
export interface ProviderUnit {
  key: string;
  name: string;
  cityExternalId: string | null;
  cityName: string | null;
  zoneExternalId: string | null;
  zoneName: string | null;
  /** Provider id the booking API must receive (representative for Pathao). */
  areaId: string;
  areaName: string;
  /** True when areaId is a deterministic stand-in for a whole zone. */
  representative: boolean;
  memberCount: number;
  homeDeliveryAvailable: boolean;
  pickupAvailable: boolean;
}

export type MatchStatus = "AUTO" | "NEEDS_REVIEW" | "UNMATCHED" | "ALREADY_MAPPED";
export type MatchMethod = "EXACT" | "ALIAS" | "NONE";

export interface MatchDecision {
  status: MatchStatus;
  method: MatchMethod;
  reason: string;
  masterLocationId: string | null;
  candidates: MasterThana[];
}

// ── normalization ───────────────────────────────────────────────────────────

export function normalizeName(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    // Possessives must not split a word: "Cox's Bazar" → "coxs bazar", which is
    // how the alias table spells it.
    .replace(/['\u2019]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Transliteration / spelling variants. Alias matches are always NEEDS_REVIEW,
 * never auto-saved. Additions must be documented variants, not guesses.
 */
const ALIAS_GROUPS: string[][] = [
  ["chattogram", "chittagong"],
  ["cumilla", "comilla"],
  ["barishal", "barisal"],
  ["bogura", "bogra"],
  ["jashore", "jessore"],
  ["jhalokati", "jhalokathi"],
  ["chapainawabganj", "chapainababganj"],
  ["netrakona", "netrokona"],
  ["moulvibazar", "maulvibazar"],
  ["coxs bazar", "coxbazar"],
  ["goalanda", "goalundo"],
  ["khagrachhari", "khagrachari"],
  ["lakshmipur", "laxmipur"],
  ["kishoreganj", "kishorganj"],
  ["munshiganj", "munshigonj"],
  ["narayanganj", "narayangonj"],
  ["sirajganj", "sirajgonj"],
  ["jhenaidah", "jhenidah"],
  ["kushtia", "kustia"],
  ["gopalganj", "gopalgonj"],
  ["gaibandha", "gaibanda"],
  ["joypurhat", "jaipurhat"],
  ["mymensingh", "mymensing"],
  ["dhaka cantt", "dhaka cantonment", "cantonment"],
  ["new market", "newmarket"],
  ["lalbag", "lalbagh"],
  ["sabujbag", "sabujbagh"],
  ["mohammadpur", "muhammadpur"],
  ["keraniganj", "karaniganj"],
];

const ALIAS_CANON = new Map<string, string>();
for (const group of ALIAS_GROUPS) {
  const canonical = group[0];
  for (const member of group) {
    ALIAS_CANON.set(normalizeName(member), canonical);
  }
}

export function aliasEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  const ca = ALIAS_CANON.get(na);
  const cb = ALIAS_CANON.get(nb);
  return Boolean(ca && cb && ca === cb);
}

// ── unit building ───────────────────────────────────────────────────────────

const numeric = (id: string | null | undefined): number => {
  const n = Number(id);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
};

/**
 * Collapses provider location rows into mapping units.
 *
 * Pathao: one unit per ZONE row; its AREA rows supply the representative
 * booking id, memberCount and capabilities but never the unit name.
 * RedX: each THANA row is its own unit (no zone concept).
 *
 * THANA rows that still carry a zone id are legacy Pathao area rows from
 * before the ZONE/AREA split; they are skipped so a partially resynced
 * catalogue cannot produce duplicate or wrong-level units.
 */
export function buildProviderUnits(rows: ProviderUnitSource[]): ProviderUnit[] {
  const zones = new Map<string, ProviderUnitSource>();
  const areasByZone = new Map<string, ProviderUnitSource[]>();
  const thanaRows: ProviderUnitSource[] = [];

  for (const row of rows) {
    if (row.level === "ZONE") {
      const zoneId = row.zoneExternalId ?? row.externalId;
      if (!zones.has(zoneId)) zones.set(zoneId, row);
      continue;
    }
    if (row.level === "AREA") {
      if (!row.zoneExternalId) continue;
      const list = areasByZone.get(row.zoneExternalId) ?? [];
      list.push(row);
      areasByZone.set(row.zoneExternalId, list);
    }
  }
  for (const row of rows) {
    if (row.level !== "THANA") continue;
    // A thana row is only flat when it has no zone id. Rows that carry one are
    // legacy Pathao area rows awaiting a resync, not RedX-style thanas.
    if (row.zoneExternalId) continue;
    thanaRows.push(row);
  }

  const units: ProviderUnit[] = [];

  for (const [zoneId, zone] of zones) {
    const members = areasByZone.get(zoneId) ?? [];
    // The unit's name is the zone's own name. No fallback to an area name:
    // that would compare a booking area against a master thana.
    const unitName = (zone.zoneName ?? zone.name ?? "").trim();
    const normalizedUnit = normalizeName(unitName);
    const sameAsZone = members.filter(
      (m) => normalizedUnit !== "" && normalizeName(m.areaName ?? m.name) === normalizedUnit,
    );
    const pool = sameAsZone.length ? sameAsZone : members;
    const representative = pool.length
      ? [...pool].sort((a, b) => numeric(a.externalId) - numeric(b.externalId))[0]
      : null;

    units.push({
      key: `zone:${zoneId}`,
      name: unitName,
      cityExternalId: zone.cityExternalId ?? members[0]?.cityExternalId ?? null,
      cityName: zone.cityName ?? members[0]?.cityName ?? null,
      zoneExternalId: zoneId,
      zoneName: zone.zoneName ?? zone.name ?? null,
      areaId: representative?.externalId ?? "",
      areaName: representative ? representative.areaName ?? representative.name : "",
      representative: members.length > 1,
      memberCount: members.length,
      homeDeliveryAvailable:
        members.length === 0 || members.some((m) => m.homeDeliveryAvailable !== false),
      pickupAvailable: members.some((m) => m.pickupAvailable === true),
    });
  }

  for (const row of thanaRows) {
    units.push({
      key: `row:${row.externalId}`,
      name: (row.name ?? "").trim(),
      cityExternalId: row.cityExternalId ?? null,
      cityName: row.cityName ?? null,
      zoneExternalId: null,
      zoneName: null,
      areaId: row.externalId,
      areaName: row.areaName ?? row.name,
      representative: false,
      memberCount: 1,
      homeDeliveryAvailable: row.homeDeliveryAvailable !== false,
      pickupAvailable: row.pickupAvailable === true,
    });
  }

  return units;
}

// ── matching ────────────────────────────────────────────────────────────────

const sameName = (a: string, b: string) => {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  return Boolean(na) && na === nb;
};

const sameParent = (master: MasterThana, unit: ProviderUnit) =>
  Boolean(unit.cityName) && sameName(master.parentDistrictName, unit.cityName as string);

const aliasParent = (master: MasterThana, unit: ProviderUnit) =>
  Boolean(unit.cityName) && aliasEqual(master.parentDistrictName, unit.cityName);

const isSeeded = (m: MasterThana) =>
  Boolean(m.externalCode && m.externalCode.startsWith("SEED-BD-"));

export function decideMatch(unit: ProviderUnit, master: MasterThana[]): MatchDecision {
  // A unit with no name of its own (e.g. a zone row with no zone name) is never
  // matched — not even by a member area's name.
  if (!normalizeName(unit.name)) {
    return {
      status: "NEEDS_REVIEW",
      method: "NONE",
      reason: "Provider unit has no zone name — review required",
      masterLocationId: null,
      candidates: [],
    };
  }
  // A zone with no area rows has no id the booking API can accept.
  if (!unit.areaId) {
    return {
      status: "NEEDS_REVIEW",
      method: "NONE",
      reason: "Zone has no bookable area rows",
      masterLocationId: null,
      candidates: [],
    };
  }

  // Legacy rows (no SEED-BD-* code) are never candidates: junk duplicates of
  // real names would force the seeded row into review. Legacy rows are not
  // modified or deleted; they are simply not matched automatically.
  const seeded = master.filter(isSeeded);
  const exact = seeded.filter((m) => sameName(m.name, unit.name));

  if (exact.length) {
    const inParent = exact.filter((m) => sameParent(m, unit));
    if (inParent.length === 1) {
      return {
        status: "AUTO",
        method: "EXACT",
        reason: "Exact name and parent district",
        masterLocationId: inParent[0].id,
        candidates: inParent,
      };
    }
    if (inParent.length > 1) {
      return {
        status: "NEEDS_REVIEW",
        method: "EXACT",
        reason: `${inParent.length} master locations match inside the parent district`,
        masterLocationId: null,
        candidates: inParent,
      };
    }
    return {
      status: "NEEDS_REVIEW",
      method: "EXACT",
      reason: unit.cityName
        ? `Name matches, but only outside parent district "${unit.cityName}"`
        : "Name matches, but the provider row has no parent district",
      masterLocationId: null,
      candidates: exact.slice(0, 5),
    };
  }

  const alias = seeded.filter((m) => aliasEqual(m.name, unit.name));
  if (alias.length) {
    const inParent = alias.filter((m) => sameParent(m, unit) || aliasParent(m, unit));
    const candidates = inParent.length ? inParent : alias;
    return {
      status: "NEEDS_REVIEW",
      method: "ALIAS",
      reason:
        candidates.length === 1
          ? "Spelling variant of a master name — review required"
          : `${candidates.length} spelling-variant candidates — review required`,
      masterLocationId: null,
      candidates: candidates.slice(0, 5),
    };
  }

  return {
    status: "UNMATCHED",
    method: "NONE",
    reason: "No master location with this name",
    masterLocationId: null,
    candidates: [],
  };
}

export function summaryOf(units: Array<{ decision: MatchDecision }>) {
  const stats = {
    total: units.length,
    auto: 0,
    needsReview: 0,
    unmatched: 0,
    alreadyMapped: 0,
  };
  for (const u of units) {
    if (u.decision.status === "AUTO") stats.auto += 1;
    else if (u.decision.status === "NEEDS_REVIEW") stats.needsReview += 1;
    else if (u.decision.status === "ALREADY_MAPPED") stats.alreadyMapped += 1;
    else stats.unmatched += 1;
  }
  return stats;
}
