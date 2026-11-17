// src/modules/auth/controllers/mfa.controller.ts
// HTTP handlers for user-account MFA: enrollment, verification, disable,
// recovery codes, status, sessions and the admin-managed enforcement policy.
//
// Scope rules:
//  - Management endpoints are self-scoped by req.user.rawId ONLY (set by
//    authenticateUser from the verified token + DB). A userId from the body
//    is never trusted — vendor isolation and employee boundaries are
//    preserved by construction.
//  - /verify and /enrollment/start are public but capability-scoped: they
//    act only on the identity embedded in an unguessable Redis challenge
//    created by a successful first-factor login.
//  - Secrets, recovery codes and tokens are never logged.
import type { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../../../config/prisma.ts";
import type { AuthRequest } from "../../../middlewares/auth.middleware.ts";
import * as loginHistoryService from "../services/loginHistory.service.ts";
import { issueAuthSessionResponse } from "../utils/session-response.util.ts";
import {
  getMfaStatus,
  startEnrollment,
  confirmEnrollment,
  verifySecondFactor,
  disableMfa,
} from "../mfa/mfa.service.ts";
import {
  regenerateRecoveryCodes,
} from "../mfa/recovery-code.service.ts";
import {
  getChallenge,
  consumeChallenge,
  registerFailedAttempt,
} from "../mfa/mfa-challenge.service.ts";
import {
  getMfaPolicy,
  saveMfaPolicy,
} from "../mfa/mfa-policy.service.ts";
import {
  listAuthSessions,
  revokeOwnAuthSession,
} from "../services/authSession.service.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

async function verifyCurrentPassword(userId: string, password: unknown): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { password: true },
  });
  if (!user) return false;
  // Social-only accounts have no password hash; the authenticated session is
  // the proof of possession for them.
  if (!user.password) return true;
  if (typeof password !== "string" || password.length === 0) return false;
  return bcrypt.compare(password, user.password);
}

function accountLabel(user: { email: string | null; phone: string | null; id: string }): string {
  return user.email ?? user.phone ?? user.id;
}

// ── Authenticated management endpoints ─────────────────────────────────────

// GET /api/auth/mfa/status
export const status = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const view = await getMfaStatus("user", userId);
    return res.json(view);
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// POST /api/auth/mfa/setup/start  { password }
export const setupStart = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (!(await verifyCurrentPassword(userId, req.body?.password))) {
      return res.status(403).json({ message: "Invalid password" });
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, phone: true },
    });
    if (!user) return res.status(401).json({ message: "Unauthorized" });
    const enrollment = await startEnrollment("user", userId, accountLabel(user));
    return res.json(enrollment);
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// POST /api/auth/mfa/setup/verify  { code }
export const setupVerify = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const { code } = req.body ?? {};
    const result = await confirmEnrollment("user", userId, code);
    return res.json({ message: "MFA enabled", recoveryCodes: result.recoveryCodes });
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// POST /api/auth/mfa/disable  { password, code | recoveryCode }
export const disable = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (!(await verifyCurrentPassword(userId, req.body?.password))) {
      return res.status(403).json({ message: "Invalid password" });
    }
    const ok = await verifySecondFactor("user", userId, {
      code: req.body?.code,
      recoveryCode: req.body?.recoveryCode,
    });
    if (!ok) return res.status(403).json({ message: "Invalid verification code" });
    await disableMfa("user", userId);
    return res.json({ message: "MFA disabled" });
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// POST /api/auth/mfa/recovery-codes/regenerate  { password, code }
export const regenerateCodes = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (!(await verifyCurrentPassword(userId, req.body?.password))) {
      return res.status(403).json({ message: "Invalid password" });
    }
    const ok = await verifySecondFactor("user", userId, { code: req.body?.code });
    if (!ok) return res.status(403).json({ message: "Invalid verification code" });
    const recoveryCodes = await regenerateRecoveryCodes("user", userId);
    return res.json({ recoveryCodes });
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// GET /api/auth/mfa/sessions
export const sessions = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    return res.json({ sessions: await listAuthSessions(userId) });
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// DELETE /api/auth/mfa/sessions/:sessionId
export const revokeSession = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.rawId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const ok = await revokeOwnAuthSession(userId, req.params.sessionId);
    if (!ok) return res.status(404).json({ message: "Session not found" });
    return res.json({ message: "Session revoked" });
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// ── Admin policy endpoints (mounted with ADMIN role guard) ─────────────────

// GET /api/auth/mfa/policy
export const getPolicy = async (_req: AuthRequest, res: Response) => {
  try {
    return res.json(await getMfaPolicy());
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// PUT /api/auth/mfa/policy
export const putPolicy = async (req: AuthRequest, res: Response) => {
  try {
    const saved = await saveMfaPolicy(req.body);
    return res.json(saved);
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// ── Public, challenge-scoped endpoints ─────────────────────────────────────

// POST /api/auth/mfa/enrollment/start  { challengeId }
// For policy-enforced users who must enroll during login. The challenge
// (created after a valid first factor) is the only capability required.
export const enrollmentStart = async (req: Request, res: Response) => {
  try {
    const { challengeId } = req.body ?? {};
    const payload = await getChallenge(challengeId);
    if (!payload || payload.kind !== "user" || payload.purpose !== "login" || !payload.enrollmentRequired) {
      return res.status(400).json({ message: "Invalid or expired challenge" });
    }
    const user = await prisma.user.findUnique({
      where: { id: payload.subjectId },
      select: { id: true, email: true, phone: true, isActive: true },
    });
    if (!user || !user.isActive) {
      return res.status(400).json({ message: "Invalid or expired challenge" });
    }
    const enrollment = await startEnrollment("user", user.id, accountLabel(user));
    return res.json(enrollment);
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};

// POST /api/auth/mfa/verify  { challengeId, code | recoveryCode }
// Completes an MFA-gated login. Tokens are issued ONLY here (or in the
// ungated login path) — never before the second factor succeeds.
export const verify = async (req: Request, res: Response) => {
  const { challengeId, code, recoveryCode } = req.body ?? {};
  try {
    const payload = await getChallenge(challengeId);
    if (!payload || payload.kind !== "user" || payload.purpose !== "login") {
      return res.status(400).json({ message: "Invalid or expired challenge" });
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.subjectId },
      include: { vendor: true, employee: true, customerProfile: true },
    });
    if (!user || !user.isActive) {
      return res.status(400).json({ message: "Invalid or expired challenge" });
    }

    if (payload.enrollmentRequired) {
      // Policy-enforced first login: the code confirms the pending enrollment.
      try {
        const result = await confirmEnrollment("user", user.id, code);
        await consumeChallenge(challengeId);
        loginHistoryService.recordLoginAttempt({
          req, userId: user.id, success: true, method: "MFA",
          attemptedEmail: user.email ?? undefined,
          attemptedPhone: user.phone ?? undefined,
        });
        return issueAuthSessionResponse(req, res, user, {
          extra: { mfaEnrolled: true, recoveryCodes: result.recoveryCodes },
        });
      } catch {
        const burned = await registerFailedAttempt(challengeId);
        loginHistoryService.recordLoginAttempt({
          req, userId: user.id, success: false, method: "MFA",
          attemptedEmail: user.email ?? undefined,
          attemptedPhone: user.phone ?? undefined,
          failureReason: "MFA_ENROLLMENT_VERIFY_FAILED",
        });
        return res.status(401).json({
          message: burned
            ? "Too many attempts. Please login again."
            : "Invalid verification code",
          ...(burned ? {} : { enrollmentRequired: true }),
        });
      }
    }

    const ok = await verifySecondFactor("user", user.id, { code, recoveryCode });
    if (!ok) {
      const burned = await registerFailedAttempt(challengeId);
      loginHistoryService.recordLoginAttempt({
        req, userId: user.id, success: false, method: "MFA",
        attemptedEmail: user.email ?? undefined,
        attemptedPhone: user.phone ?? undefined,
        failureReason: "MFA_VERIFY_FAILED",
      });
      return res.status(401).json({
        message: burned
          ? "Too many attempts. Please login again."
          : "Invalid verification code",
      });
    }

    await consumeChallenge(challengeId);
    loginHistoryService.recordLoginAttempt({
      req, userId: user.id, success: true, method: "MFA",
      attemptedEmail: user.email ?? undefined,
      attemptedPhone: user.phone ?? undefined,
    });
    return issueAuthSessionResponse(req, res, user);
  } catch (err: any) {
    return res.status(400).json({ message: err.message });
  }
};
