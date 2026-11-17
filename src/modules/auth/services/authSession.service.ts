// src/modules/auth/services/authSession.service.ts
// Server-side refresh-token registry for user accounts (AuthSession).
//
// Mirrors the proven AgentSession design from agent-auth.service.ts:
//  - every issued refresh token is registered (only its SHA-256 is stored)
//  - refresh rotates: the old token is single-use, a new session carries the
//    new token
//  - replay of a long-revoked token is treated as theft: ALL of the user's
//    sessions are revoked
//  - logout / password change / password reset revoke sessions server-side
//
// Rollout: legacy stateless refresh tokens (issued before this registry
// existed, no session row) are still accepted while AUTH_SESSION_ROLLOUT is
// "accept-both" (default). Set it to "registry-only" once all outstanding
// legacy tokens have expired (max 7 days) to enforce the registry.
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { prisma } from "../../../config/prisma.ts";
import { sha256Hex } from "../mfa/mfa-crypto.util.ts";

const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET;
if (!REFRESH_TOKEN_SECRET) throw new Error("REFRESH_TOKEN_SECRET is required");

/**
 * True when the AuthSession table simply isn't there yet — the migration is
 * additive and deployed separately from the code, so during rollout every
 * registry call degrades gracefully to the pre-registry behavior instead of
 * breaking login/refresh. P2021 = missing table, P2022 = missing column.
 */
export function isMissingSessionTable(err: unknown): boolean {
  const code = (err as any)?.code;
  return code === "P2021" || code === "P2022";
}

let warnedMissingTable = false;
function warnMissingTableOnce(): void {
  if (warnedMissingTable) return;
  warnedMissingTable = true;
  console.warn(
    "[auth] auth_sessions table not found — refresh-token registry disabled until the MFA migration is applied"
  );
}

export const REFRESH_RACE_WINDOW_MS = 30_000;
export const REFRESH_SESSION_TTL_SECONDS = 24 * 60 * 60; // matches 1d JWT TTL

export type SessionMeta = { ip: string | null; userAgent: string | null };

function rolloutMode(): "accept-both" | "registry-only" {
  return process.env.AUTH_SESSION_ROLLOUT === "registry-only"
    ? "registry-only"
    : "accept-both";
}

interface RefreshPayload {
  id: string;
  role: string;
  emailorphone: string | null;
  vendorId?: string | null;
  jti?: string;
  iat: number;
  exp: number;
}

/**
 * Sign a refresh JWT for the registry flow. Same claims shape as the legacy
 * token (so downstream eligibility logic is unchanged) plus a unique jti so
 * two tokens issued in the same second can never collide on the unique hash.
 */
function signRefreshToken(user: {
  id: string;
  role: string;
  email?: string | null;
  phone?: string | null;
  vendorId?: string | null;
}): string {
  const payload: Record<string, unknown> = {
    id: user.id,
    role: user.role,
    emailorphone: user.email ?? user.phone ?? null,
    jti: crypto.randomUUID(),
  };
  if (user.role === "VENDOR" && user.vendorId) payload.vendorId = user.vendorId;
  return jwt.sign(payload, REFRESH_TOKEN_SECRET as string, { expiresIn: "1d" });
}

/** Issue a new refresh token and register its session row. */
export async function createAuthSession(
  user: {
    id: string;
    role: string;
    email?: string | null;
    phone?: string | null;
    vendorId?: string | null;
  },
  meta: SessionMeta
): Promise<{ refreshToken: string; refreshExpiresAt: Date }> {
  const refreshToken = signRefreshToken(user);
  const expiresAt = new Date(Date.now() + REFRESH_SESSION_TTL_SECONDS * 1000);
  try {
    await prisma.authSession.create({
      data: {
        userId: user.id,
        refreshTokenHash: sha256Hex(refreshToken),
        ip: meta.ip,
        userAgent: meta.userAgent,
        expiresAt,
        lastUsedAt: new Date(),
      },
      select: { id: true },
    });
  } catch (err) {
    // Migration not applied yet: the token works as a legacy stateless token.
    if (isMissingSessionTable(err)) warnMissingTableOnce();
    else if ((err as any)?.code !== "P2002") throw err;
  }
  return { refreshToken, refreshExpiresAt: expiresAt };
}

export type RefreshOutcome =
  | { kind: "rotated"; payload: RefreshPayload; refreshToken: string; refreshExpiresAt: Date }
  | { kind: "legacy"; payload: RefreshPayload };

/**
 * Validate + rotate a refresh token against the registry.
 * Throws Error("unauthorized") for any invalid token — callers must map this
 * to the same 403 response as the legacy flow (no account-state detail).
 */
export async function rotateAuthSession(
  rawToken: string,
  meta: SessionMeta
): Promise<RefreshOutcome> {
  const unauthorized = () => new Error("unauthorized");

  let payload: RefreshPayload;
  try {
    payload = jwt.verify(rawToken, REFRESH_TOKEN_SECRET as string, {
      algorithms: ["HS256"],
    }) as RefreshPayload;
  } catch {
    throw unauthorized();
  }

  let session: { id: string; userId: string; revokedAt: Date | null; expiresAt: Date } | null;
  try {
    session = await prisma.authSession.findUnique({
      where: { refreshTokenHash: sha256Hex(rawToken) },
      select: { id: true, userId: true, revokedAt: true, expiresAt: true },
    });
  } catch (err) {
    // Migration not applied yet: behave exactly like the pre-registry flow.
    if (isMissingSessionTable(err)) {
      warnMissingTableOnce();
      if (rolloutMode() === "registry-only") throw unauthorized();
      return { kind: "legacy", payload };
    }
    throw err;
  }

  if (!session) {
    // Pre-registry token. Accept while rolling out; reject once enforced.
    if (rolloutMode() === "registry-only") throw unauthorized();
    return { kind: "legacy", payload };
  }

  if (session.revokedAt) {
    if (Date.now() - session.revokedAt.getTime() > REFRESH_RACE_WINDOW_MS) {
      // A long-revoked token being replayed: assume theft, end everything.
      await revokeAllUserSessions(session.userId);
      console.warn(
        `[auth] revoked refresh token replayed for user ${session.userId}; all sessions revoked`
      );
    }
    throw unauthorized();
  }

  if (session.expiresAt <= new Date()) throw unauthorized();

  // Rotate: the old token is single-use (guarded claim), the new session row
  // carries the new token.
  const rotated = await prisma.$transaction(async (tx) => {
    const claim = await tx.authSession.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: new Date(), lastUsedAt: new Date() },
    });
    if (claim.count !== 1) return null;

    const refreshToken = signRefreshToken({
      id: payload.id,
      role: payload.role,
      email: payload.emailorphone?.includes("@") ? payload.emailorphone : null,
      phone: payload.emailorphone && !payload.emailorphone.includes("@") ? payload.emailorphone : null,
      vendorId: payload.vendorId ?? null,
    });
    const expiresAt = new Date(Date.now() + REFRESH_SESSION_TTL_SECONDS * 1000);
    await tx.authSession.create({
      data: {
        userId: session.userId,
        refreshTokenHash: sha256Hex(refreshToken),
        ip: meta.ip,
        userAgent: meta.userAgent,
        expiresAt,
        lastUsedAt: new Date(),
      },
      select: { id: true },
    });
    return { refreshToken, refreshExpiresAt: expiresAt };
  });

  if (!rotated) throw unauthorized();
  return { kind: "rotated", payload, ...rotated };
}

/**
 * Register a session row for an already-signed (legacy-shaped) refresh
 * token. Used by flows that must keep their existing token/cookie contract
 * (e.g. social login). A same-second duplicate token (no jti) collides on
 * the unique hash — caught and ignored so login still succeeds.
 */
export async function registerSessionForToken(
  userId: string,
  rawToken: string,
  meta: SessionMeta
): Promise<void> {
  try {
    await prisma.authSession.create({
      data: {
        userId,
        refreshTokenHash: sha256Hex(rawToken),
        ip: meta.ip,
        userAgent: meta.userAgent,
        expiresAt: new Date(Date.now() + REFRESH_SESSION_TTL_SECONDS * 1000),
        lastUsedAt: new Date(),
      },
      select: { id: true },
    });
  } catch (err: any) {
    if (isMissingSessionTable(err)) warnMissingTableOnce();
    else if (err?.code !== "P2002") throw err;
  }
}

/** Revoke the session backing a specific raw refresh token (logout). */
export async function revokeAuthSessionByToken(rawToken: string): Promise<void> {
  try {
    await prisma.authSession.updateMany({
      where: { refreshTokenHash: sha256Hex(rawToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  } catch (err) {
    if (isMissingSessionTable(err)) warnMissingTableOnce();
    else throw err;
  }
}

/** Revoke every active session of a user (theft, password change/reset). */
export async function revokeAllUserSessions(userId: string): Promise<void> {
  try {
    await prisma.authSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  } catch (err) {
    if (isMissingSessionTable(err)) warnMissingTableOnce();
    else throw err;
  }
}

/** Sessions visible to the user in security settings (active + recent). */
export async function listAuthSessions(userId: string) {
  let sessions: {
    id: string; ip: string | null; userAgent: string | null;
    createdAt: Date; lastUsedAt: Date | null; expiresAt: Date; revokedAt: Date | null;
  }[];
  try {
    sessions = await prisma.authSession.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 25,
      select: {
        id: true,
        ip: true,
        userAgent: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
        revokedAt: true,
      },
    });
  } catch (err) {
    // Migration not applied yet: nothing to show.
    if (isMissingSessionTable(err)) return [];
    throw err;
  }
  return sessions.map((s) => ({
    id: s.id,
    ip: s.ip,
    userAgent: s.userAgent,
    createdAt: s.createdAt.toISOString(),
    lastUsedAt: s.lastUsedAt ? s.lastUsedAt.toISOString() : null,
    active: !s.revokedAt && s.expiresAt > new Date(),
    revokedAt: s.revokedAt ? s.revokedAt.toISOString() : null,
  }));
}

/** Revoke one of the user's own sessions by id (self-service). */
export async function revokeOwnAuthSession(
  userId: string,
  sessionId: string
): Promise<boolean> {
  try {
    const result = await prisma.authSession.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count === 1;
  } catch (err) {
    if (isMissingSessionTable(err)) return false;
    throw err;
  }
}
