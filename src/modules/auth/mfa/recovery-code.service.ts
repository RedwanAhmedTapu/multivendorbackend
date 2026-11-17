// src/modules/auth/mfa/recovery-code.service.ts
// Single-use MFA recovery codes.
//
// Codes are generated as 10 grouped alphanumeric strings (e.g. "k7f2-9qxm-4pdw").
// Only the SHA-256 hash is stored (MfaRecoveryCode / AgentMfaRecoveryCode);
// the plaintext is returned to the caller exactly once and never logged.
import crypto from "crypto";
import { prisma } from "../../../config/prisma.ts";
import { sha256Hex } from "./mfa-crypto.util.ts";

export const RECOVERY_CODE_COUNT = 10;

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i ambiguity

function generateOneCode(): string {
  const bytes = crypto.randomBytes(12);
  const chars: string[] = [];
  for (let i = 0; i < 12; i++) {
    chars.push(CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]);
  }
  // Group as xxxx-xxxx-xxxx for readability.
  return [chars.slice(0, 4).join(""), chars.slice(4, 8).join(""), chars.slice(8, 12).join("")].join("-");
}

/** Normalize user input: strip spaces, lowercase. */
export function normalizeRecoveryCode(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, "");
}

type IdentityKind = "user" | "agent";

// The union of the user/agent Prisma delegates is not statically callable;
// both expose the same surface, so a single `any`-typed accessor is used.
function delegate(kind: IdentityKind): any {
  return kind === "user" ? prisma.mfaRecoveryCode : prisma.agentMfaRecoveryCode;
}

function ownerField(kind: IdentityKind): "userId" | "agentId" {
  return kind === "user" ? "userId" : "agentId";
}

/**
 * Replace ALL existing recovery codes for the identity with a fresh set.
 * Returns the plaintext codes — show them to the caller exactly once.
 * Deletion + creation run in one transaction so the identity is never left
 * without codes mid-operation.
 */
export async function regenerateRecoveryCodes(
  kind: IdentityKind,
  ownerId: string
): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateOneCode);
  const field = ownerField(kind);

  await prisma.$transaction(async (tx) => {
    const table: any = kind === "user" ? tx.mfaRecoveryCode : tx.agentMfaRecoveryCode;
    await table.deleteMany({ where: { [field]: ownerId } });
    await table.createMany({
      data: codes.map((code) => ({
        [field]: ownerId,
        codeHash: sha256Hex(code),
      })),
    });
  });

  return codes;
}

/**
 * Attempt to consume a recovery code. Atomic single-use: the code is marked
 * used in the same update that validates it, so concurrent submissions of the
 * same code can succeed at most once.
 */
export async function consumeRecoveryCode(
  kind: IdentityKind,
  ownerId: string,
  input: string
): Promise<boolean> {
  const normalized = normalizeRecoveryCode(input);
  if (!/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/.test(normalized)) return false;

  const result = await delegate(kind).updateMany({
    where: {
      [ownerField(kind)]: ownerId,
      codeHash: sha256Hex(normalized),
      usedAt: null,
    },
    data: { usedAt: new Date() },
  });

  return result.count === 1;
}

/** How many unused codes remain (for status UI). */
export async function countRemainingRecoveryCodes(
  kind: IdentityKind,
  ownerId: string
): Promise<number> {
  return delegate(kind).count({
    where: { [ownerField(kind)]: ownerId, usedAt: null },
  });
}
