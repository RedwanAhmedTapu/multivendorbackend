// src/modules/auth/mfa/mfa-challenge.service.ts
// Redis-backed MFA login challenge store.
//
// A challenge is created after first-factor authentication (password, passkey
// or social) succeeds for an MFA-protected identity. It proves possession of
// the first factor for a short window while the second factor is verified.
//
// Properties:
//  - 5-minute TTL, distributed (safe across the 3-replica deployment)
//  - single-use: GETDEL on success atomically consumes the challenge
//  - attempt-capped: a separate atomic counter burns the challenge after
//    MAX_ATTEMPTS failed verifications
//  - opaque id: the challengeId is an unguessable UUID; the payload (userId,
//    kind, purpose) never leaves the server
import crypto from "crypto";
import redisClient from "../../../config/redis.ts";

export const CHALLENGE_TTL_SECONDS = 300; // 5 minutes
export const MAX_ATTEMPTS = 5;

export type MfaChallengePurpose =
  | "login" // second factor of an interactive login
  | "password-reset"; // second factor before a password reset is applied

export interface MfaChallengePayload {
  kind: "user" | "agent";
  subjectId: string; // User.id or Agent.id
  purpose: MfaChallengePurpose;
  // True when the subject is policy-enforced but not yet enrolled: the verify
  // endpoint must run enrollment instead of a TOTP check.
  enrollmentRequired: boolean;
  // Opaque context the issuer needs after verification (e.g. reset token id).
  context?: Record<string, string>;
}

const challengeKey = (id: string) => `mfa:challenge:${id}`;
const attemptsKey = (id: string) => `mfa:attempts:${id}`;

export async function createChallenge(
  payload: MfaChallengePayload
): Promise<string> {
  const id = crypto.randomUUID();
  await redisClient.set(challengeKey(id), JSON.stringify(payload), {
    EX: CHALLENGE_TTL_SECONDS,
  });
  return id;
}

export async function getChallenge(
  id: string
): Promise<MfaChallengePayload | null> {
  if (typeof id !== "string" || id.length > 64) return null;
  const raw = await redisClient.get(challengeKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as MfaChallengePayload;
  } catch {
    return null;
  }
}

/** Atomically consume the challenge so it cannot be replayed. */
export async function consumeChallenge(
  id: string
): Promise<MfaChallengePayload | null> {
  if (typeof id !== "string" || id.length > 64) return null;
  const raw = await redisClient.getDel(challengeKey(id));
  await redisClient.del(attemptsKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as MfaChallengePayload;
  } catch {
    return null;
  }
}

/**
 * Register a failed verification attempt. Returns true when the attempt cap
 * has been reached and the challenge has been burned (caller must treat the
 * challenge as dead and force a fresh login).
 */
export async function registerFailedAttempt(id: string): Promise<boolean> {
  const attempts = await redisClient.incr(attemptsKey(id));
  if (attempts === 1) {
    await redisClient.expire(attemptsKey(id), CHALLENGE_TTL_SECONDS);
  }
  if (attempts >= MAX_ATTEMPTS) {
    await redisClient.del(challengeKey(id));
    await redisClient.del(attemptsKey(id));
    return true;
  }
  return false;
}
