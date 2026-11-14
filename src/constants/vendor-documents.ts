import type { DocumentType } from "@prisma/client";

/**
 * The vendor's verification context, as far as document requirements go.
 * `accountType` is the Prisma AccountType ("INDIVIDUAL" | "BUSINESS").
 */
export interface VendorDocumentContext {
  accountType?: string | null;
  vatRegistered?: boolean | null;
}

export interface VendorDocumentTypeConfig {
  label: string;
  /** True when the document is never approved without an expiry date. */
  requiresExpiry: boolean;
  /** Relative weight in the compliance score (all current types: 1). */
  weight: number;
  /** True when this vendor must have the document on file at all. */
  requiredFor: (ctx: VendorDocumentContext) => boolean;
}

const isBusiness = (ctx: VendorDocumentContext) => ctx.accountType === "BUSINESS";

/**
 * Single source of truth for document requirements. The admin verification
 * form mirrors the `requiresExpiry` column, and the compliance score uses
 * `weight` × `requiredFor` to decide which documents count.
 */
export const VENDOR_DOCUMENT_TYPES: Record<DocumentType, VendorDocumentTypeConfig> = {
  NATIONAL_ID_FRONT: {
    label: "National ID (front)",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => true,
  },
  NATIONAL_ID_BACK: {
    label: "National ID (back)",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => true,
  },
  PASSPORT_FRONT: {
    label: "Passport (front)",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => false,
  },
  PASSPORT_BACK: {
    label: "Passport (back)",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => false,
  },
  TRADE_LICENSE: {
    label: "Trade license",
    requiresExpiry: true,
    weight: 1,
    requiredFor: isBusiness,
  },
  RJSC_REGISTRATION: {
    label: "RJSC registration",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => false,
  },
  TIN_CERTIFICATE: {
    label: "TIN certificate",
    requiresExpiry: false,
    weight: 1,
    requiredFor: isBusiness,
  },
  VAT_CERTIFICATE: {
    label: "VAT certificate",
    requiresExpiry: true,
    weight: 1,
    // Only VAT-registered vendors need to keep one on file; if one is uploaded
    // anyway it still needs an expiry date to be approved.
    requiredFor: (ctx) => ctx.vatRegistered === true,
  },
  OTHER: {
    label: "Other document",
    requiresExpiry: false,
    weight: 1,
    requiredFor: () => false,
  },
};

/** Document types that must carry an expiry date before approval. */
export const DOCUMENT_EXPIRY_REQUIRED_TYPES: readonly DocumentType[] = (
  Object.keys(VENDOR_DOCUMENT_TYPES) as DocumentType[]
).filter((type) => VENDOR_DOCUMENT_TYPES[type].requiresExpiry);

export function documentRequiresExpiry(type: DocumentType | string): boolean {
  return (DOCUMENT_EXPIRY_REQUIRED_TYPES as readonly string[]).includes(type);
}

export function vendorDocumentTypeConfig(type: DocumentType | string): VendorDocumentTypeConfig | null {
  return (VENDOR_DOCUMENT_TYPES as Record<string, VendorDocumentTypeConfig>)[type] ?? null;
}

/** Documents this vendor is expected to keep on file (order follows the map). */
export function requiredDocumentTypes(ctx: VendorDocumentContext): DocumentType[] {
  return (Object.keys(VENDOR_DOCUMENT_TYPES) as DocumentType[]).filter((type) =>
    VENDOR_DOCUMENT_TYPES[type].requiredFor(ctx),
  );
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
