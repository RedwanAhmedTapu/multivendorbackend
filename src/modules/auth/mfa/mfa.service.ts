// src/modules/auth/mfa/mfa.service.ts
// Central MFA state machine for user and agent identities.
//
// Enrollment lifecycle: startEnrollment (PENDING + encrypted secret) →
// confirmEnrollment (first valid TOTP → ENABLED + recovery codes shown once).
// Secrets are AES-256-GCM encrypted at rest and are never logged or returned
// after the enrollment response.
import { prisma } from "../../../config/prisma.ts";
import { encryptSecret, decryptSecret } from "./mfa-crypto.util.ts";
import {
  generateTotpSecret,
  buildOtpauthUrl,
  buildQrCodeDataUrl,
  verifyTotpCode,
} from "./totp.service.ts";
import {
  regenerateRecoveryCodes,
  consumeRecoveryCode,
  countRemainingRecoveryCodes,
} from "./recovery-code.service.ts";
import {
  getMfaPolicy,
  isMfaEnforcedFor,
  type MfaPolicy,
} from "./mfa-policy.service.ts";

export type IdentityKind = "user" | "agent";

// The union of the user/agent Prisma delegates is not statically callable;
// both expose the same surface, so a single `any`-typed accessor is used.
function mfaTable(kind: IdentityKind): any {
  return kind === "user" ? prisma.userMfa : prisma.agentMfa;
}

function ownerField(kind: IdentityKind): "userId" | "agentId" {
  return kind === "user" ? "userId" : "agentId";
}

/**
 * True when the MFA tables simply aren't there yet — the migration is
 * additive and deployed separately from the code, so reads degrade to
 * "not enrolled" (login stays available) instead of breaking authentication.
 * P2021 = missing table, P2022 = missing column.
 */
function isMissingMfaTable(err: unknown): boolean {
  const code = (err as any)?.code;
  return code === "P2021" || code === "P2022";
}

export interface MfaStatusView {
  enrolled: boolean;
  enabledAt: string | null;
  lastUsedAt: string | null;
  remainingRecoveryCodes: number;
}

export async function getMfaStatus(
  kind: IdentityKind,
  ownerId: string
): Promise<MfaStatusView> {
  let mfa: any = null;
  try {
    mfa = await mfaTable(kind).findUnique({
      where: { [ownerField(kind)]: ownerId } as any,
    });
  } catch (err) {
    if (!isMissingMfaTable(err)) throw err;
  }
  const enrolled = mfa?.status === "ENABLED";
  return {
    enrolled,
    enabledAt: enrolled && mfa?.enabledAt ? mfa.enabledAt.toISOString() : null,
    lastUsedAt: enrolled && mfa?.lastUsedAt ? mfa.lastUsedAt.toISOString() : null,
    remainingRecoveryCodes: enrolled
      ? await countRemainingRecoveryCodes(kind, ownerId)
      : 0,
  };
}

/**
 * Begin (or restart) TOTP enrollment. Any previous PENDING secret is replaced;
 * an already-ENABLED enrollment is refused (disable first).
 * Returns the otpauth URL + QR data URL; the plaintext secret is included for
 * manual entry and MUST NOT be logged.
 */
export async function startEnrollment(
  kind: IdentityKind,
  ownerId: string,
  accountLabel: string
): Promise<{ otpauthUrl: string; qrCodeDataUrl: string; manualEntrySecret: string }> {
  const existing = await mfaTable(kind).findUnique({
    where: { [ownerField(kind)]: ownerId } as any,
  });
  if (existing?.status === "ENABLED") {
    throw new Error("MFA is already enabled. Disable it before re-enrolling.");
  }

  const secret = await generateTotpSecret();
  const totpSecretEnc = encryptSecret(secret);

  try {
    await mfaTable(kind).upsert({
      where: { [ownerField(kind)]: ownerId } as any,
      create: {
        [ownerField(kind)]: ownerId,
        totpSecretEnc,
        status: "PENDING",
      } as any,
      update: { totpSecretEnc, status: "PENDING", enabledAt: null },
    });
  } catch (err) {
    if (isMissingMfaTable(err)) {
      throw new Error("MFA is not available yet — database migration pending");
    }
    throw err;
  }

  const otpauthUrl = buildOtpauthUrl(accountLabel, secret);
  const qrCodeDataUrl = await buildQrCodeDataUrl(otpauthUrl);
  return { otpauthUrl, qrCodeDataUrl, manualEntrySecret: secret };
}

/**
 * Confirm enrollment with the first TOTP code. On success the identity is
 * ENABLED and a fresh recovery-code set is returned (shown exactly once).
 */
export async function confirmEnrollment(
  kind: IdentityKind,
  ownerId: string,
  code: string
): Promise<{ recoveryCodes: string[] }> {
  const mfa = await mfaTable(kind).findUnique({
    where: { [ownerField(kind)]: ownerId } as any,
  });
  if (!mfa || mfa.status !== "PENDING") {
    throw new Error("No pending MFA enrollment. Start setup first.");
  }

  const secret = decryptSecret(mfa.totpSecretEnc);
  if (!(await verifyTotpCode(secret, code))) {
    throw new Error("Invalid verification code");
  }

  await mfaTable(kind).update({
    where: { id: mfa.id },
    data: { status: "ENABLED", enabledAt: new Date(), lastUsedAt: new Date() },
  });

  const recoveryCodes = await regenerateRecoveryCodes(kind, ownerId);
  return { recoveryCodes };
}

/**
 * Verify a second factor during login / password reset: either a TOTP code
 * or a single-use recovery code. Touches lastUsedAt on TOTP success.
 */
export async function verifySecondFactor(
  kind: IdentityKind,
  ownerId: string,
  input: { code?: string; recoveryCode?: string }
): Promise<boolean> {
  let mfa: any = null;
  try {
    mfa = await mfaTable(kind).findUnique({
      where: { [ownerField(kind)]: ownerId } as any,
    });
  } catch (err) {
    if (isMissingMfaTable(err)) return false;
    throw err;
  }
  if (!mfa || mfa.status !== "ENABLED") return false;

  if (typeof input.code === "string") {
    const secret = decryptSecret(mfa.totpSecretEnc);
    const ok = await verifyTotpCode(secret, input.code);
    if (ok) {
      await mfaTable(kind).update({
        where: { id: mfa.id },
        data: { lastUsedAt: new Date() },
      });
    }
    return ok;
  }

  if (typeof input.recoveryCode === "string") {
    return consumeRecoveryCode(kind, ownerId, input.recoveryCode);
  }

  return false;
}

/** Disable MFA and invalidate all recovery codes. */
export async function disableMfa(kind: IdentityKind, ownerId: string): Promise<void> {
  const field = ownerField(kind);
  await prisma.$transaction(async (tx) => {
    const table: any = kind === "user" ? tx.userMfa : tx.agentMfa;
    await table.update({
      where: { [field]: ownerId } as any,
      data: { status: "DISABLED" },
    });
    const codes: any = kind === "user" ? tx.mfaRecoveryCode : tx.agentMfaRecoveryCode;
    await codes.deleteMany({ where: { [field]: ownerId } });
  });
}

export interface MfaLoginRequirement {
  /** Second factor (or enrollment) must be completed before tokens issue. */
  required: boolean;
  /** Identity has an ENABLED TOTP enrollment. */
  enrolled: boolean;
  /** Policy-enforced but not enrolled — verify endpoint must enroll first. */
  enrollmentRequired: boolean;
  policy: MfaPolicy;
}

/**
 * Compute the MFA requirement for a user at login time. The decision uses
 * only database state (role, vendor/employee links, UserMfa row, policy).
 */
export async function getUserMfaRequirement(user: {
  id: string;
  role: string;
  vendorId: string | null;
  employee?: { vendorId: string | null } | null;
}): Promise<MfaLoginRequirement> {
  const policy = await getMfaPolicy();
  let mfa: any = null;
  try {
    mfa = await prisma.userMfa.findUnique({ where: { userId: user.id } });
  } catch (err) {
    if (!isMissingMfaTable(err)) throw err;
  }
  const enrolled = mfa?.status === "ENABLED";

  // The employee link decides platform-staff vs vendor-staff enforcement.
  // Not every login path loads the relation (passkey login returns a plain
  // user), so fetch it when missing.
  let employeeVendorId: string | null | undefined = user.employee?.vendorId;
  if (user.role.toUpperCase() === "EMPLOYEE" && user.employee === undefined) {
    const employee = await prisma.employee.findFirst({
      where: { userId: user.id, isActive: true },
      select: { vendorId: true },
    });
    employeeVendorId = employee?.vendorId ?? null;
  }

  const enforced = isMfaEnforcedFor(policy, {
    role: user.role,
    vendorId: user.vendorId,
    employeeVendorId: employeeVendorId ?? null,
  });

  return {
    required: enrolled || enforced,
    enrolled,
    enrollmentRequired: enforced && !enrolled,
    policy,
  };
}

/** Agent variant — agent MFA is voluntary (no policy enforcement yet). */
export async function getAgentMfaRequirement(agentId: string): Promise<MfaLoginRequirement> {
  const policy = await getMfaPolicy();
  let mfa: any = null;
  try {
    mfa = await prisma.agentMfa.findUnique({ where: { agentId } });
  } catch (err) {
    if (!isMissingMfaTable(err)) throw err;
  }
  const enrolled = mfa?.status === "ENABLED";
  return {
    required: enrolled,
    enrolled,
    enrollmentRequired: false,
    policy,
  };
}
