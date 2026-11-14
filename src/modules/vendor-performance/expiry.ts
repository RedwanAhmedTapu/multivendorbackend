// src/modules/vendor-performance/expiry.ts
//
// Phase 3.5: pure rules for the admin "set expiry" action. The sweep turns an
// approved time-boxed document with no date into EXPIRY_UNKNOWN; recording a
// future date revives it to APPROVED. Past dates are accepted (the admin may
// be transcribing an old document) but never approve it.

import {
  documentRequiresExpiry,
  parseOptionalDate,
} from "../../constants/vendor-documents.ts";

export interface ExpiryDocumentLike {
  id?: string;
  type: string;
  status: string;
  expiresAt: Date | null;
}

export interface PlannedExpiry {
  expiresAt: Date;
  /** Status to store alongside the date. */
  status: string;
  /** False when the stored date already matches (idempotent re-send). */
  changed: boolean;
  /** True when EXPIRY_UNKNOWN / EXPIRED becomes APPROVED. */
  revived: boolean;
}

export function planDocumentExpiry(
  document: ExpiryDocumentLike,
  rawExpiresAt: unknown,
  now: Date = new Date(),
): PlannedExpiry {
  if (!documentRequiresExpiry(document.type)) {
    throw Object.assign(
      new Error(`${document.type} does not use an expiry date`),
      { statusCode: 422 },
    );
  }

  const expiresAt = parseOptionalDate(rawExpiresAt);
  if (expiresAt === undefined || expiresAt === null) {
    throw Object.assign(new Error("expiresAt is required"), { statusCode: 400 });
  }

  const changed = !document.expiresAt || document.expiresAt.getTime() !== expiresAt.getTime();
  const revived =
    expiresAt.getTime() > now.getTime() &&
    (document.status === "EXPIRY_UNKNOWN" || document.status === "EXPIRED");

  return {
    expiresAt,
    status: revived ? "APPROVED" : document.status,
    changed,
    revived,
  };
}
