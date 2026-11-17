// src/modules/auth/mfa/mfa-policy.service.ts
// Server-side MFA enforcement policy.
//
// Stored in the existing key/value `settings` table under the "mfa-policy"
// key (same pattern as other admin-managed JSON settings) so no new table is
// required. Defaults are fail-safe-permissive (everything optional) until an
// admin explicitly enables enforcement; the enforcement decision itself is
// ALWAYS computed server-side from the database role — never from client
// input.
import { prisma } from "../../../config/prisma.ts";

export const MFA_POLICY_KEY = "mfa-policy";

export interface MfaPolicy {
  /** role = ADMIN */
  enforceAdmin: boolean;
  /** role = EMPLOYEE with vendorId = null (platform staff) */
  enforcePlatformEmployee: boolean;
  /** role = VENDOR (vendor owner accounts) */
  enforceVendorOwner: boolean;
  /** Allow email-OTP as a fallback second factor when TOTP is unavailable. */
  emailOtpFallbackEnabled: boolean;
  /** Days an enforced-but-unenrolled user may defer enrollment. 0 = immediate. */
  enrollmentGraceDays: number;
}

export const DEFAULT_MFA_POLICY: MfaPolicy = {
  enforceAdmin: false,
  enforcePlatformEmployee: false,
  enforceVendorOwner: false,
  emailOtpFallbackEnabled: false,
  enrollmentGraceDays: 0,
};

function sanitizePolicy(raw: unknown): MfaPolicy {
  const input = (raw ?? {}) as Record<string, unknown>;
  return {
    enforceAdmin: input.enforceAdmin === true,
    enforcePlatformEmployee: input.enforcePlatformEmployee === true,
    enforceVendorOwner: input.enforceVendorOwner === true,
    emailOtpFallbackEnabled: input.emailOtpFallbackEnabled === true,
    enrollmentGraceDays:
      typeof input.enrollmentGraceDays === "number" &&
      Number.isInteger(input.enrollmentGraceDays) &&
      input.enrollmentGraceDays >= 0 &&
      input.enrollmentGraceDays <= 90
        ? input.enrollmentGraceDays
        : 0,
  };
}

export async function getMfaPolicy(): Promise<MfaPolicy> {
  const row = await prisma.setting.findUnique({ where: { key: MFA_POLICY_KEY } });
  if (!row) return DEFAULT_MFA_POLICY;
  return sanitizePolicy(row.value);
}

export async function saveMfaPolicy(policy: MfaPolicy): Promise<MfaPolicy> {
  const clean = sanitizePolicy(policy);
  await prisma.setting.upsert({
    where: { key: MFA_POLICY_KEY },
    create: { key: MFA_POLICY_KEY, value: clean as any },
    update: { value: clean as any },
  });
  return clean;
}

interface PolicySubject {
  role: string; // UserRole from the database
  vendorId: string | null; // User.vendorId (vendor owner link)
  employeeVendorId?: string | null; // Employee.vendorId for EMPLOYEE rows
}

/**
 * Is MFA mandatory for this identity right now?
 * Vendor employees (EMPLOYEE linked to a vendor) are intentionally NOT
 * enforced by policy — they can opt in voluntarily. Platform employees
 * (vendorId = null), vendor owners and admins follow the policy flags.
 */
export function isMfaEnforcedFor(policy: MfaPolicy, subject: PolicySubject): boolean {
  const role = subject.role.toUpperCase();
  if (role === "ADMIN") return policy.enforceAdmin;
  if (role === "VENDOR") return policy.enforceVendorOwner;
  if (role === "EMPLOYEE") {
    const isPlatformEmployee = !subject.employeeVendorId;
    return isPlatformEmployee && policy.enforcePlatformEmployee;
  }
  return false;
}
