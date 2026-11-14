/**
 * Admin cancellation reasons. The category is mandatory at the API boundary;
 * the free-text note is optional. Stored on VendorOrder.cancelReason as
 * "CATEGORY" or "CATEGORY: note" (the column is a plain string).
 */
export const ADMIN_CANCEL_CATEGORIES = [
  "VENDOR_UNABLE",
  "CUSTOMER_REQUEST",
  "FRAUD",
  "OUT_OF_STOCK",
  "OTHER",
] as const;

export type AdminCancelCategory = (typeof ADMIN_CANCEL_CATEGORIES)[number];

export function normalizeAdminCancelCategory(value: unknown): AdminCancelCategory | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (ADMIN_CANCEL_CATEGORIES as readonly string[]).includes(upper)
    ? (upper as AdminCancelCategory)
    : null;
}

export function buildCancelReason(category: AdminCancelCategory, note?: string | null): string {
  const trimmed = (note ?? "").trim();
  return trimmed ? `${category}: ${trimmed}` : category;
}
