// src/modules/payouts/payout.accounts.ts
//
// The vendor's payout destination. Exactly one active account per vendor may be
// `isPayoutDefault`; only VERIFIED accounts are payable, and a grandfathered
// account stops being selectable once its window expires. Full account numbers
// never leave the database through an API: callers get a masked snapshot and a
// hash that detects a changed destination between drafting and approval.

import { createHash } from "node:crypto";
import { maskAccountNumber } from "./payout.rules.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PayoutDb = any;

export interface VendorAccountRow {
  id: string;
  vendorId: string;
  type: string; // BANK | MOBILE_BANKING | CARD | CASH
  bankBranchId?: string | null;
  accountName?: string | null;
  accountNumber?: string | null;
  mobileProvider?: string | null;
  walletNumber?: string | null;
  walletKind?: string | null;
  label?: string | null;
  isPayoutDefault?: boolean;
  isActive?: boolean;
  payoutStatus?: string;
  grandfatheredUntil?: Date | string | null;
  verifiedAt?: Date | string | null;
  verificationSource?: string | null;
}

export interface AccountSnapshot {
  paymentAccountId: string;
  paymentMethod: string; // instrument type
  paymentProviderName: string | null; // "BKASH" etc.; null for banks
  accountHolderNameSnapshot: string | null;
  maskedNumberSnapshot: string;
  accountSnapshotHash: string;
  accountSnapshotAt: string;
}

export const PAYOUT_INSTRUMENTS = ["BANK", "MOBILE_BANKING"] as const;
export type PayoutInstrument = (typeof PAYOUT_INSTRUMENTS)[number];

export const rawAccountNumber = (acc: Pick<VendorAccountRow, "type" | "accountNumber" | "walletNumber">): string =>
  String((acc.type === "BANK" ? acc.accountNumber : acc.walletNumber) ?? "").trim();

export const accountHolder = (acc: Pick<VendorAccountRow, "accountName" | "label">): string | null =>
  (acc.accountName ?? acc.label ?? null) || null;

/** Deterministic hash of the identifying fields; detects a changed destination. */
export function accountHash(acc: VendorAccountRow): string {
  const identity = [acc.id, acc.vendorId, acc.type, accountHolder(acc) ?? "", rawAccountNumber(acc), acc.mobileProvider ?? "", acc.bankBranchId ?? "", acc.walletKind ?? ""].join("|");
  return createHash("sha256").update(identity).digest("hex");
}

/** Hash of the whole batch membership as it stood when it was approved. */
export function membershipHash(items: { vendorId: string; amount: unknown; accountSnapshotHash?: string | null }[]): string {
  const rows = [...items]
    .map((i) => `${i.vendorId}:${String(i.amount)}:${i.accountSnapshotHash ?? ""}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(rows).digest("hex");
}

export function accountSnapshot(acc: VendorAccountRow, now: Date): AccountSnapshot {
  return {
    paymentAccountId: acc.id,
    paymentMethod: acc.type,
    paymentProviderName: acc.type === "MOBILE_BANKING" ? (acc.mobileProvider ?? null) : null,
    accountHolderNameSnapshot: accountHolder(acc),
    maskedNumberSnapshot: maskAccountNumber(rawAccountNumber(acc)),
    accountSnapshotHash: accountHash(acc),
    accountSnapshotAt: now.toISOString(),
  };
}

/** Verified, active, non-card, default account whose grandfathered window (if any) has not expired. */
export function accountUsable(acc: VendorAccountRow | null | undefined, now: Date): boolean {
  if (!acc) return false;
  if (!acc.isActive) return false;
  if (acc.payoutStatus !== "VERIFIED") return false;
  if (acc.type === "CARD" || !PAYOUT_INSTRUMENTS.includes(acc.type as PayoutInstrument)) return false;
  if (acc.grandfatheredUntil && new Date(acc.grandfatheredUntil).getTime() <= now.getTime()) return false;
  if (!rawAccountNumber(acc)) return false;
  return true;
}

export async function resolvePayoutAccount(db: PayoutDb, vendorId: string, now: Date): Promise<VendorAccountRow | null> {
  const candidates: VendorAccountRow[] = await db.vendorPaymentAccount.findMany({
    where: { vendorId, isPayoutDefault: true, isActive: true, payoutStatus: "VERIFIED" },
    orderBy: { updatedAt: "desc" },
  });
  for (const acc of candidates) if (accountUsable(acc, now)) return acc;
  return null;
}

// ─── create / edit validation ───────────────────────────────────────────────

export interface AccountInput {
  type: PayoutInstrument;
  bankBranchId?: string | null;
  accountName?: string | null;
  accountNumber?: string | null;
  mobileProvider?: string | null;
  walletNumber?: string | null;
  walletKind?: string | null;
  label?: string | null;
}

const providerOk = (v: unknown): boolean => ["BKASH", "NAGAD", "ROCKET", "UPAY", "OTHER"].includes(String(v).toUpperCase());

export function validateAccountInput(input: unknown): { ok: true; value: AccountInput } | { ok: false; message: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  const type = String(i.type ?? "").toUpperCase();
  const clean = (v: unknown, max = 120) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const label = clean(i.label, 80) || null;
  if (!PAYOUT_INSTRUMENTS.includes(type as PayoutInstrument)) return { ok: false, message: "Choose bank transfer or mobile banking (card payouts are not enabled)" };
  if (type === "BANK") {
    const bankBranchId = clean(i.bankBranchId, 60) || null;
    const accountName = clean(i.accountName, 120) || null;
    const accountNumber = clean(i.accountNumber, 40).replace(/\s+/g, "");
    if (!bankBranchId) return { ok: false, message: "Select a bank branch" };
    if (!accountName || accountName.length < 2) return { ok: false, message: "Enter the account holder name" };
    if (!/^\d{6,34}$/.test(accountNumber)) return { ok: false, message: "Account number must be 6 to 34 digits" };
    return { ok: true, value: { type: "BANK", bankBranchId, accountName, accountNumber, label } };
  }
  const mobileProvider = String(i.mobileProvider ?? "").toUpperCase();
  const walletNumber = clean(i.walletNumber, 20).replace(/\s+/g, "");
  if (!providerOk(mobileProvider)) return { ok: false, message: "Choose a mobile banking provider" };
  if (!/^01\d{9}$/.test(walletNumber)) return { ok: false, message: "Wallet number must be 11 digits starting with 01" };
  const walletKind = clean(i.walletKind, 20) || null;
  return { ok: true, value: { type: "MOBILE_BANKING", mobileProvider, walletNumber, walletKind, label: label ?? accountHolderNameFallback(mobileProvider, walletNumber) } };
}

const accountHolderNameFallback = (provider: string, wallet: string) => `${provider} ${maskAccountNumber(wallet)}`;

/** Identity fields that may not be changed once an account is verified. */
export function changedIdentityFields(acc: VendorAccountRow, input: AccountInput): string[] {
  const changed: string[] = [];
  if (acc.type !== input.type) changed.push("type");
  if (input.type === "BANK") {
    if ((acc.bankBranchId ?? null) !== (input.bankBranchId ?? null)) changed.push("bankBranchId");
    if ((acc.accountName ?? null) !== (input.accountName ?? null)) changed.push("accountName");
    if (rawAccountNumber(acc) !== (input.accountNumber ?? "")) changed.push("accountNumber");
  } else {
    if ((acc.mobileProvider ?? null) !== (input.mobileProvider ?? null)) changed.push("mobileProvider");
    if (rawAccountNumber(acc) !== (input.walletNumber ?? "")) changed.push("walletNumber");
  }
  return changed;
}

export const accountLabel = (acc: VendorAccountRow): string | null =>
  acc.label ?? (acc.type === "BANK" ? acc.accountName ?? null : acc.mobileProvider ?? null);
