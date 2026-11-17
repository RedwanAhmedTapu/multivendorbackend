// src/modules/auth/utils/challengeStore.util.ts
// Redis-backed WebAuthn challenge store.
//
// Replaces the previous in-memory Map, which broke in the 3-replica
// deployment: a challenge saved on replica A could not be consumed when the
// verify request landed on replica B. Same exported function names, now
// async. 5-minute TTL, single-use (atomic GETDEL).
import redisClient from "../../../config/redis.ts";

export interface ChallengeEntry {
  challenge: string;
  userId?: string;
}

const TTL_SECONDS = 5 * 60;
const key = (challengeId: string) => `webauthn:challenge:${challengeId}`;

export async function saveChallenge(
  challengeId: string,
  challenge: string,
  userId?: string
): Promise<void> {
  const entry: ChallengeEntry = { challenge, ...(userId ? { userId } : {}) };
  await redisClient.set(key(challengeId), JSON.stringify(entry), { EX: TTL_SECONDS });
}

/** Single-use read: the challenge is consumed regardless of outcome. */
export async function consumeChallenge(
  challengeId: string
): Promise<ChallengeEntry | null> {
  if (typeof challengeId !== "string" || challengeId.length > 64) return null;
  const raw = await redisClient.getDel(key(challengeId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ChallengeEntry;
  } catch {
    return null;
  }
}
