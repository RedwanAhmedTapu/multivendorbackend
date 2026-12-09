// src/modules/vendor-performance/kyc.ts
//
// Phase 2: pure KYC rules used by both the daily sweep job and the snapshot.
// No DB access — the job loads documents and applies these verdicts.
//
// States are deliberately additive to DocumentVerificationStatus:
//   VALID / EXPIRING_SOON / EXPIRY_UNKNOWN / EXPIRED / MISSING / REJECTED
// EXPIRY_UNKNOWN (approved document with no date on file) earns half credit
// and NEVER restricts; only a document that is past expiresAt + grace does.

import {
  requiredDocumentTypes,
  vendorDocumentTypeConfig,
  type VendorDocumentContext,
} from "../../constants/vendor-documents.ts";
import { DAY_MS } from "./metrics.ts";

export interface KycDocumentLike {
  type: string;
  status: string;
  expiresAt: Date | null;
  /** Used to pick the newest row when a type has more than one upload. */
  createdAt?: Date;
}

export type KycState =
  | "VALID"
  | "EXPIRING_SOON"
  | "EXPIRY_UNKNOWN"
  | "EXPIRED"
  | "MISSING"
  | "REJECTED";

export interface KycConfig {
  graceDays: number;
  /** Reminder thresholds; the largest of them is also "expiring soon". */
  noticeWindows: readonly number[];
}

/** Whole days from now until expiry (negative once expired). */
export function daysUntilExpiry(expiresAt: Date, now: Date): number {
  return Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS);
}

/**
 * The reminder window a document belongs to today, or null when it is not
 * within any window. Windows are crossed largest-to-smallest (30 → 15 → 7);
 * the ledger's unique (document, window) makes each reminder one-shot.
 */
export function expiryNoticeWindow(
  days: number,
  windows: readonly number[],
): number | null {
  if (!Number.isFinite(days) || days < 0) return null;
  const ascending = [...windows].sort((a, b) => a - b);
  for (const window of ascending) {
    if (days <= window) return window;
  }
  return null;
}

const approvedLike = (status: string) => status === "APPROVED" || status === "EXPIRY_UNKNOWN";

export function documentState(
  doc: Pick<KycDocumentLike, "type" | "status" | "expiresAt">,
  now: Date,
  expiringSoonDays: number,
): KycState {
  const requiresExpiry = vendorDocumentTypeConfig(doc.type)?.requiresExpiry ?? false;
  if (!doc.expiresAt) {
    if (!approvedLike(doc.status)) {
      return doc.status === "REJECTED" ? "REJECTED" : "MISSING";
    }
    // A document that does not require an expiry is valid without one; a
    // time-boxed type approved without a date is "unknown", not expired.
    return requiresExpiry ? "EXPIRY_UNKNOWN" : "VALID";
  }
  if (doc.status === "EXPIRED" || doc.expiresAt.getTime() <= now.getTime()) {
    return approvedLike(doc.status) || doc.status === "EXPIRED" ? "EXPIRED" : "MISSING";
  }
  if (!approvedLike(doc.status)) {
    return doc.status === "REJECTED" ? "REJECTED" : "MISSING";
  }
  const days = daysUntilExpiry(doc.expiresAt, now);
  return days <= expiringSoonDays ? "EXPIRING_SOON" : "VALID";
}

export const STATE_RANK: Record<KycState, number> = {
  VALID: 5,
  EXPIRING_SOON: 4,
  EXPIRY_UNKNOWN: 3,
  MISSING: 2,
  REJECTED: 1,
  EXPIRED: 0,
};

/** Best (most favourable) document per type; newest wins on a tie. */
function bestDocumentsByType(
  docs: readonly KycDocumentLike[],
  now: Date,
  expiringSoonDays: number,
): Map<string, KycDocumentLike & { state: KycState }> {
  const best = new Map<string, KycDocumentLike & { state: KycState }>();
  for (const doc of docs) {
    const state = documentState(doc, now, expiringSoonDays);
    const current = best.get(doc.type);
    if (!current) {
      best.set(doc.type, { ...doc, state });
      continue;
    }
    const newer =
      (doc.createdAt?.getTime() ?? 0) >= (current.createdAt?.getTime() ?? 0);
    if (STATE_RANK[state] > STATE_RANK[current.state] || (state === current.state && newer)) {
      best.set(doc.type, { ...doc, state });
    }
  }
  return best;
}

const creditFor = (state: KycState): number => {
  switch (state) {
    case "VALID":
    case "EXPIRING_SOON":
      return 1;
    case "EXPIRY_UNKNOWN":
      return 0.5;
    default:
      return 0;
  }
};

/**
 * Weighted share of required documents that are currently valid, 0-100.
 * EXPIRY_UNKNOWN counts as half; expired/rejected/missing count as zero.
 * Null when the vendor has no required document types at all.
 */
export function kycValidWeightPct(
  docs: readonly KycDocumentLike[],
  ctx: VendorDocumentContext,
  now: Date,
  config: KycConfig,
): number | null {
  const required = requiredDocumentTypes(ctx);
  if (!required.length) return null;
  const expiringSoonDays = Math.max(...config.noticeWindows, 0);
  const best = bestDocumentsByType(docs, now, expiringSoonDays);

  let total = 0;
  let credit = 0;
  for (const type of required) {
    total += 1;
    const doc = best.get(type);
    credit += doc ? creditFor(doc.state) : 0;
  }
  if (total === 0) return null;
  return (credit / total) * 100;
}

/**
 * True when a required document is past its expiry + grace window. Missing or
 * EXPIRY_UNKNOWN documents never restrict; a renewed valid document clears it.
 */
export function shouldRestrictKyc(
  docs: readonly KycDocumentLike[],
  ctx: VendorDocumentContext,
  now: Date,
  config: KycConfig,
): boolean {
  const required = requiredDocumentTypes(ctx);
  if (!required.length) return false;
  const best = bestDocumentsByType(docs, now, Math.max(...config.noticeWindows, 0));

  for (const type of required) {
    const doc = best.get(type);
    if (!doc) continue; // missing documents are a catalog problem, not a lock
    if (doc.state === "VALID" || doc.state === "EXPIRING_SOON" || doc.state === "EXPIRY_UNKNOWN") {
      continue;
    }
    if (!doc.expiresAt) continue;
    const status = doc.status;
    if (status !== "APPROVED" && status !== "EXPIRED") continue;
    if (doc.expiresAt.getTime() + config.graceDays * DAY_MS <= now.getTime()) return true;
  }
  return false;
}

/**
 * One headline status for the snapshot/UI. Restriction wins, then missing,
 * then unknown expiry, then expiring soon, then valid.
 */
export function kycStatus(
  docs: readonly KycDocumentLike[],
  ctx: VendorDocumentContext,
  now: Date,
  config: KycConfig,
): string | null {
  const required = requiredDocumentTypes(ctx);
  if (!required.length) return null;
  if (shouldRestrictKyc(docs, ctx, now, config)) return "EXPIRED";

  const best = bestDocumentsByType(docs, now, Math.max(...config.noticeWindows, 0));
  const states = required.map((type) => best.get(type)?.state ?? "MISSING");
  if (states.some((s) => s === "MISSING" || s === "REJECTED")) return "MISSING";
  if (states.some((s) => s === "EXPIRY_UNKNOWN")) return "EXPIRY_UNKNOWN";
  if (states.some((s) => s === "EXPIRING_SOON")) return "EXPIRING_SOON";
  return "VALID";
}
