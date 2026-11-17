// src/modules/auth/utils/session-response.util.ts
// Single funnel for issuing an authenticated user session: access token +
// registered refresh session (AuthSession) + httpOnly cookie + JSON body.
// Every post-authentication path (password login, MFA verify, social login,
// passkey login) must issue tokens through here so the refresh registry,
// rotation and theft detection apply uniformly.
import type { Request, Response } from "express";
import * as authService from "../services/auth.service.ts";
import { createAuthSession } from "../services/authSession.service.ts";

export function sessionMetaFrom(req: Request): { ip: string | null; userAgent: string | null } {
  return {
    ip: req.ip ?? null,
    userAgent: (req.headers?.["user-agent"] as string | undefined) ?? null,
  };
}

export async function issueAuthSessionResponse(
  req: Request,
  res: Response,
  user: any,
  opts?: { message?: string; extra?: Record<string, unknown> }
): Promise<void> {
  const { accessToken } = authService.generateTokens(user);
  const { refreshToken } = await createAuthSession(user, sessionMetaFrom(req));

  res.cookie("refreshToken", refreshToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 24 * 60 * 60 * 1000,
  });

  res.json({
    message: opts?.message ?? "Login successful",
    accessToken,
    user: authService.toPublicUser(user),
    ...(opts?.extra ?? {}),
  });
}
