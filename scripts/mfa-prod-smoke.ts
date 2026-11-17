// scripts/mfa-prod-smoke.ts
//
// Post-migration production smoke test for 20261111000000_mfa_authsession.
// Creates ONE throwaway CUSTOMER user and ONE throwaway Agent, exercises the
// MFA + AuthSession flows against the real services/DB/Redis, then deletes
// both (cascade removes user_mfa / mfa_recovery_codes / auth_sessions /
// agent_mfa / agent_mfa_recovery_codes rows). No other data is touched.
//
//   npx tsx scripts/mfa-prod-smoke.ts
import fs from "node:fs";

// Load .env before any app module import (fail-closed modules read env at import).
for (const line of fs.readFileSync(".env", "utf8").split("\n")) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m && process.env[m[1]] === undefined) {
    process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}

const bcrypt = (await import("bcryptjs")).default;
const { prisma } = await import("../src/config/prisma.ts");
const { initRedis } = await import("../src/config/redis.ts");
await initRedis(); // server.ts normally does this at boot; challenges are Redis-backed
const totp = await import("../src/modules/auth/mfa/totp.service.ts");
const mfa = await import("../src/modules/auth/mfa/mfa.service.ts");
const challenge = await import("../src/modules/auth/mfa/mfa-challenge.service.ts");
const sessions = await import("../src/modules/auth/services/authSession.service.ts");
const authService = await import("../src/modules/auth/services/auth.service.ts");
const { agentDb } = await import("../src/modules/agent/agent-db.ts");
const agentAuth = await import("../src/modules/agent/services/agent-auth.service.ts");

const tag = `mfa-smoke-${Date.now()}`;
const email = `${tag}@example.com`;
const password = "smoke-pass-123";
const meta = { ip: "127.0.0.1", userAgent: "mfa-prod-smoke" };

let userId: string | null = null;
let agentId: string | null = null;
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push([name, ok, detail]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  // ── Setup: throwaway user + agent ─────────────────────────────────────────
  const user = await prisma.user.create({
    data: {
      name: "MFA Smoke Test",
      email,
      password: await bcrypt.hash(password, 10),
      role: "CUSTOMER",
      isVerified: true,
      isActive: true,
      customerProfile: { create: {} },
    },
  });
  userId = user.id;
  const agent = await agentDb.prisma.agent.create({
    data: {
      agentCode: `SMOKE${Date.now().toString(36).toUpperCase()}`.slice(0, 12),
      name: "MFA Smoke Agent",
      email,
      passwordHash: await bcrypt.hash(password, 10),
      referralCode: `SMK${Date.now().toString(36).toUpperCase()}`,
      status: "ACTIVE",
    },
  });
  agentId = agent.id;

  // ── 1. Existing login regression (no MFA) ─────────────────────────────────
  const login = await authService.loginUser(email, undefined, password);
  check("existing login regression (no MFA → user returned)", login.user.id === userId);
  const req0 = await mfa.getUserMfaRequirement({ ...login.user, employee: (login.user as any).employee });
  check("non-enrolled account is not challenged", req0.required === false);

  // ── 2. MFA enrollment + verification (user) ───────────────────────────────
  const enroll = await mfa.startEnrollment("user", userId, email);
  check("enrollment start returns QR + manual secret", !!enroll.qrCodeDataUrl && !!enroll.manualEntrySecret);
  const code1 = await totp.generateCurrentCode(enroll.manualEntrySecret);
  const confirmed = await mfa.confirmEnrollment("user", userId, code1);
  check("enrollment verify enables MFA + returns 10 recovery codes", confirmed.recoveryCodes.length === 10);

  const req1 = await mfa.getUserMfaRequirement({ id: userId, role: "CUSTOMER", vendorId: null });
  check("enrolled account now requires MFA", req1.required === true && req1.enrollmentRequired === false);

  const challengeId = await challenge.createChallenge({
    kind: "user", subjectId: userId, purpose: "login", enrollmentRequired: false,
  });
  const payload = await challenge.getChallenge(challengeId);
  check("login challenge stored in Redis", payload?.subjectId === userId);
  const code2 = await totp.generateCurrentCode(enroll.manualEntrySecret);
  const ok = await mfa.verifySecondFactor("user", userId, { code: code2 });
  check("TOTP verification succeeds", ok === true);
  await challenge.consumeChallenge(challengeId);
  check("challenge is single-use (consumed)", (await challenge.getChallenge(challengeId)) === null);

  const recovery = confirmed.recoveryCodes[0];
  const okRecovery = await mfa.verifySecondFactor("user", userId, { recoveryCode: recovery });
  const okRecoveryReuse = await mfa.verifySecondFactor("user", userId, { recoveryCode: recovery });
  check("recovery code works once, reuse rejected", okRecovery === true && okRecoveryReuse === false);

  // ── 3. Session refresh rotation + revocation ──────────────────────────────
  const s1 = await sessions.createAuthSession(
    { id: userId, role: "CUSTOMER", email }, meta
  );
  const r1 = await sessions.rotateAuthSession(s1.refreshToken, meta);
  check("refresh rotates (new token issued)", r1.kind === "rotated" && (r1 as any).refreshToken !== s1.refreshToken);
  let replayRejected = false;
  try {
    await sessions.rotateAuthSession(s1.refreshToken, meta);
  } catch {
    replayRejected = true;
  }
  check("old refresh token is single-use (replay rejected)", replayRejected);
  await sessions.revokeAllUserSessions(userId);
  let revokedRejected = false;
  try {
    await sessions.rotateAuthSession((r1 as any).refreshToken, meta);
  } catch {
    revokedRejected = true;
  }
  check("revoke-all kills the rotated token too", revokedRejected);
  const remaining = await prisma.authSession.count({ where: { userId, revokedAt: null } });
  check("no active sessions remain after revoke-all", remaining === 0);

  // ── 4. Agent MFA login ────────────────────────────────────────────────────
  const agentEnroll = await mfa.startEnrollment("agent", agentId, email);
  const agentCode = await totp.generateCurrentCode(agentEnroll.manualEntrySecret);
  await mfa.confirmEnrollment("agent", agentId, agentCode);
  const agentLogin = await agentAuth.loginAgent({ identifier: email, password }, { ip: null, userAgent: null });
  check("enrolled agent login returns challenge, no tokens", (agentLogin as any).mfaRequired === true && !(agentLogin as any).accessToken);
  const agentCode2 = await totp.generateCurrentCode(agentEnroll.manualEntrySecret);
  const done = await agentAuth.completeAgentMfaLogin(
    { challengeId: (agentLogin as any).challengeId, code: agentCode2 }, { ip: null, userAgent: null }
  );
  check("agent MFA verify issues tokens", !!done.accessToken && !!done.refreshToken);
} catch (err: any) {
  check(`FATAL: ${err?.message ?? err}`, false);
} finally {
  // ── Cleanup: delete both throwaway identities (cascades remove all MFA/session rows) ──
  try {
    if (agentId) await agentDb.prisma.agent.delete({ where: { id: agentId } });
    if (userId) await prisma.user.delete({ where: { id: userId } });
    const orphanMfa = userId ? await (prisma as any).userMfa.count({ where: { userId } }) : 0;
    const orphanSessions = userId ? await prisma.authSession.count({ where: { userId } }) : 0;
    check("cleanup complete (user, agent, MFA rows, sessions removed)", orphanMfa === 0 && orphanSessions === 0);
  } catch (e: any) {
    check(`CLEANUP FAILED for ${email} — manual removal required`, false, e?.message);
  }
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} smoke checks passed`);
process.exit(failed.length ? 1 : 0);
