import type { DocumentType } from "@prisma/client";

/**
 * Document types whose validity is time-boxed. The admin verification form
 * asks for expiresAt for these, and a document of one of these types is never
 * approved without an expiry date (new or already stored).
 */
export const DOCUMENT_EXPIRY_REQUIRED_TYPES: readonly DocumentType[] = [
  "TRADE_LICENSE",
  "TIN_CERTIFICATE",
  "VAT_CERTIFICATE",
];

export function documentRequiresExpiry(type: DocumentType | string): boolean {
  return (DOCUMENT_EXPIRY_REQUIRED_TYPES as readonly string[]).includes(type);
}

/**
 * undefined = not supplied (leave the stored value untouched)
 * null / ""  = explicitly cleared
 * Date       = parsed value (invalid input throws 400)
 */
export function parseOptionalDate(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) {
    throw Object.assign(new Error("Invalid date value"), { statusCode: 400 });
  }
  return d;
}
