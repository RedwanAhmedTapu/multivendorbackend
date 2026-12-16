// src/lib/phone.ts
//
// Canonical Bangladesh mobile number policy — single source of truth for
// every phone write boundary (registration, profile, addresses, orders,
// agent accounts). The courier boundary keeps its own stricter validator
// (courier.service.ts validatePathaoBookingPayload) which enforces the same
// canonical form at the provider edge.
//
// Canonical stored form: 01[3-9]XXXXXXXX (exactly 11 digits, trunk 0).
//
// Accepted inputs (all normalize to canonical):
//   1XXXXXXXXX          10-digit national significant number
//   01XXXXXXXXX         11-digit local format
//   +8801XXXXXXXXX      international with +
//   8801XXXXXXXXX       international without +
//   with harmless spaces, hyphens and parentheses
//
// Never silently truncates or invents digits: anything that does not reduce
// to the canonical pattern returns null.

const BD_CANONICAL_RE = /^01[3-9]\d{8}$/;
const BD_NSN_RE = /^1[3-9]\d{8}$/;

/** Normalize a user-supplied phone to canonical `01XXXXXXXXX`, or null. */
export function normalizeBdPhone(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  // Strip everything that is not a digit or a leading "+".
  let v = raw.trim().replace(/[\s\-()]/g, "");
  v = v.replace(/^\+/, "");
  if (!/^\d+$/.test(v)) return null;
  // International prefix: 880… → local 0…
  if (v.startsWith("880") && v.length === 13) v = `0${v.slice(3)}`;
  // 10-digit NSN → prepend trunk 0
  if (BD_NSN_RE.test(v)) v = `0${v}`;
  return BD_CANONICAL_RE.test(v) ? v : null;
}

/** True when the input normalizes to a canonical BD mobile. */
export function isValidBdPhone(raw: string | null | undefined): boolean {
  return normalizeBdPhone(raw) !== null;
}

/** Throwing variant for service boundaries that must reject bad input. */
export function requireBdPhone(raw: string | null | undefined, field = "phone"): string {
  const normalized = normalizeBdPhone(raw);
  if (!normalized) {
    throw new Error(`${field} must be a valid Bangladeshi mobile number (01XXXXXXXXX)`);
  }
  return normalized;
}
