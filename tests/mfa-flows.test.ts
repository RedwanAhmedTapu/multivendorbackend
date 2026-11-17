// tests/mfa-flows.test.ts
//
// MFA end-to-end flows with in-memory stubs (no database, no Redis server):
//   1. password login returns an MFA challenge instead of tokens when the
//      account is enrolled; tokens are only issued by /mfa/verify
//   2. wrong codes are capped and burn the challenge
//   3. refresh rotation: old token is single-use; revoked-token replay after
//      the race window revokes ALL sessions (theft detection)
//   4. password reset requires the second factor and revokes all sessions
//   5. agent login follows the same MFA challenge flow
//   6. rollout resilience: missing MFA/AuthSession tables (P2021) degrade to
//      pre-MFA behavior instead of breaking login
//   npx tsx --test tests/mfa-flows.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

// ── Environment (fail-closed modules read these at import) ──────────────────
const ACCESS = randomBytes(24).toString("hex");
const REFRESH = randomBytes(24).toString("hex");
process.env.ACCESS_TOKEN_SECRET = ACCESS;
process.env.REFRESH_TOKEN_SECRET = REFRESH;
process.env.AGENT_ACCESS_TOKEN_SECRET = randomBytes(24).toString("hex");
process.env.MFA_SECRET_ENCRYPTION_KEY = randomBytes(32).toString("hex");
process.env.REDIS_HOST ??= "127.0.0.1";
process.env.REDIS_PORT ??= "6379";
process.env.REDIS_PASSWORD ??= "test-only";

// ── In-memory Redis ──────────────────────────────────────────────────────────
const { default: redisClient } = await import("../src/config/redis.ts");
const redisStore = new Map<string, string>();
Object.assign(redisClient as any, {
  set: async (k: string, v: string) => (redisStore.set(k, v), "OK"),
  get: async (k: string) => redisStore.get(k) ?? null,
  getDel: async (k: string) => {
    const v = redisStore.get(k) ?? null;
    redisStore.delete(k);
    return v;
  },
  del: async (k: string) => (redisStore.delete(k), 1),
  incr: async (k: string) => {
    const n = Number(redisStore.get(k) ?? "0") + 1;
    redisStore.set(k, String(n));
    return n;
  },
  expire: async () => true,
});

// ── In-memory Prisma ─────────────────────────────────────────────────────────
const { prisma } = await import("../src/config/prisma.ts");
const { encryptSecret, sha256Hex } = await import("../src/modules/auth/mfa/mfa-crypto.util.ts");
const totp = await import("../src/modules/auth/mfa/totp.service.ts");

const KNOWN_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const PASSWORD = "correct-horse-battery";
const USER = {
  id: "U-mfa",
  name: "Mfa User",
  email: "mfa@example.com",
  phone: null as string | null,
  password: await bcrypt.hash(PASSWORD, 4), // low rounds — test speed only
  role: "CUSTOMER",
  isActive: true,
  isVerified: true,
  vendorId: null as string | null,
  vendor: null,
  employee: null,
  customerProfile: { id: "CP1" },
};
const MFA_ROW = {
  id: "MFA1",
  userId: USER.id,
  totpSecretEnc: encryptSecret(KNOWN_TOTP_SECRET),
  status: "ENABLED",
  enabledAt: new Date(),
  lastUsedAt: null as Date | null,
};

let mfaEnabled = true;
let userRows: typeof USER[] = [];
const sessionRows: any[] = [];
const recoveryRows: any[] = [];

function resetState() {
  redisStore.clear();
  sessionRows.length = 0;
  recoveryRows.length = 0;
  mfaEnabled = true;
  userRows = [{ ...USER, password: USER.password }];
}
resetState();
beforeEach(resetState);

(prisma.user as any).findFirst = async ({ where }: any) => {
  const email = where?.OR?.[0]?.email;
  const phone = where?.OR?.[1]?.phone;
  const directEmail = where?.email;
  const directPhone = where?.phone;
  return (
    userRows.find(
      (u) =>
        (email && u.email === email) ||
        (phone && u.phone === phone) ||
        (directEmail && u.email === directEmail) ||
        (directPhone && u.phone === directPhone)
    ) ?? null
  );
};
(prisma.user as any).findUnique = async ({ where }: any) =>
  userRows.find((u) => u.id === where.id || u.email === where.email) ?? null;
(prisma.user as any).update = async ({ where, data }: any) => {
  const u = userRows.find((x) => x.id === where.id);
  if (u) Object.assign(u, data);
  return u;
};
(prisma.userMfa as any).findUnique = async () =>
  mfaEnabled ? { ...MFA_ROW } : null;
(prisma.userMfa as any).update = async ({ data }: any) => {
  Object.assign(MFA_ROW, data);
  return MFA_ROW;
};
(prisma.agentMfa as any).findUnique = async () => null;
(prisma.setting as any).findUnique = async () => null; // default policy
(prisma.setting as any).upsert = async ({ create }: any) => create;
(prisma.loginHistory as any).create = async () => ({});
(prisma.$transaction as any) = async (fn: any) => fn(prisma);
(prisma.mfaRecoveryCode as any).updateMany = async ({ where, data }: any) => {
  let count = 0;
  for (const row of recoveryRows) {
    if (row.userId === where.userId && row.codeHash === where.codeHash && row.usedAt === null) {
      row.usedAt = data.usedAt;
      count++;
    }
  }
  return { count };
};

(prisma.authSession as any).create = async ({ data, select }: any) => {
  const row = { id: `S${sessionRows.length + 1}`, createdAt: new Date(), revokedAt: null, ...data };
  if (sessionRows.some((s) => s.refreshTokenHash === row.refreshTokenHash)) {
    const err: any = new Error("Unique constraint failed");
    err.code = "P2002";
    throw err;
  }
  sessionRows.push(row);
  return select ? { id: row.id } : row;
};
(prisma.authSession as any).findUnique = async ({ where }: any) =>
  sessionRows.find((s) => s.refreshTokenHash === where.refreshTokenHash) ?? null;
(prisma.authSession as any).updateMany = async ({ where, data }: any) => {
  let count = 0;
  for (const s of sessionRows) {
    const matchId = where.id ? s.id === where.id : true;
    const matchUser = where.userId ? s.userId === where.userId : true;
    const matchHash = where.refreshTokenHash ? s.refreshTokenHash === where.refreshTokenHash : true;
    const matchRevoked = "revokedAt" in where ? s.revokedAt === where.revokedAt : true;
    if (matchId && matchUser && matchHash && matchRevoked) {
      Object.assign(s, data);
      count++;
    }
  }
  return { count };
};

// ── Modules under test (imported after stubs) ────────────────────────────────
const authController = await import("../src/modules/auth/controllers/auth.controller.ts");
const mfaController = await import("../src/modules/auth/controllers/mfa.controller.ts");
const { agentDb } = await import("../src/modules/agent/agent-db.ts");

// ── HTTP mocks ────────────────────────────────────────────────────────────────
function mockRes() {
  const res: any = {
    statusCode: 200,
    cookies: {} as Record<string, string>,
    cleared: [] as string[],
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    cookie(name: string, value: string) {
      this.cookies[name] = value;
      return this;
    },
    clearCookie(name: string) {
      this.cleared.push(name);
      delete this.cookies[name];
      return this;
    },
    json(body: any) {
      this.body = body;
      return this;
    },
  };
  return res;
}
const mockReq = (body: any = {}, cookies: any = {}) =>
  ({ body, cookies, headers: { "user-agent": "mfa-flows.test" }, ip: "127.0.0.1" }) as any;

// ── 1. Login gating + verify completion ──────────────────────────────────────

test("1. MFA-enrolled login: challenge instead of tokens; /mfa/verify with a valid TOTP completes login and registers a session", async () => {
  const loginRes = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), loginRes);
  assert.equal(loginRes.body.mfaRequired, true, "no tokens before the second factor");
  assert.ok(loginRes.body.challengeId);
  assert.equal(loginRes.body.accessToken, undefined);
  assert.equal(loginRes.cookies.refreshToken, undefined, "no refresh cookie before MFA");
  assert.equal(loginRes.body.enrollmentRequired, false);

  const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
  const verifyRes = mockRes();
  await mfaController.verify(
    mockReq({ challengeId: loginRes.body.challengeId, code }),
    verifyRes
  );
  assert.equal(verifyRes.statusCode, 200, JSON.stringify(verifyRes.body));
  assert.ok(verifyRes.body.accessToken, "access token issued only after MFA");
  assert.ok(verifyRes.cookies.refreshToken, "refresh cookie set after MFA");
  assert.doesNotThrow(() => jwt.verify(verifyRes.body.accessToken, ACCESS, { algorithms: ["HS256"] }));
  assert.equal(verifyRes.body.user.password, undefined, "password hash never returned");
  assert.equal(sessionRows.length, 1, "AuthSession registered");
  assert.equal(
    sessionRows[0].refreshTokenHash,
    sha256Hex(verifyRes.cookies.refreshToken),
    "only the token hash is stored"
  );
});

test("2. MFA-enrolled login: wrong codes are 401; five failures burn the challenge", async () => {
  const loginRes = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), loginRes);
  const challengeId = loginRes.body.challengeId;

  for (let i = 0; i < 4; i++) {
    const res = mockRes();
    await mfaController.verify(mockReq({ challengeId, code: "000000" }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "Invalid verification code");
  }
  const fifth = mockRes();
  await mfaController.verify(mockReq({ challengeId, code: "000000" }), fifth);
  assert.equal(fifth.statusCode, 401);
  assert.match(fifth.body.message, /Too many attempts/);

  // Burned: even the correct code no longer works.
  const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
  const after = mockRes();
  await mfaController.verify(mockReq({ challengeId, code }), after);
  assert.equal(after.statusCode, 400, "burned challenge is invalid");
  assert.equal(after.body.accessToken, undefined);
});

test("2b. challenge is single-use: a completed login cannot be replayed", async () => {
  const loginRes = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), loginRes);
  const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
  const first = mockRes();
  await mfaController.verify(mockReq({ challengeId: loginRes.body.challengeId, code }), first);
  assert.equal(first.statusCode, 200);
  const replay = mockRes();
  await mfaController.verify(mockReq({ challengeId: loginRes.body.challengeId, code }), replay);
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.body.accessToken, undefined);
});

// ── 2c. Login without MFA is unchanged ───────────────────────────────────────

test("2c. account without MFA: login issues tokens directly (regression)", async () => {
  mfaEnabled = false;
  const res = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mfaRequired, undefined);
  assert.ok(res.body.accessToken);
  assert.ok(res.cookies.refreshToken);
  assert.equal(sessionRows.length, 1, "session registered for non-MFA login too");
  mfaEnabled = true;
});

// ── 3. Refresh rotation + theft detection ────────────────────────────────────

async function loginAndGetCookie(): Promise<string> {
  const loginRes = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), loginRes);
  const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
  const verifyRes = mockRes();
  await mfaController.verify(mockReq({ challengeId: loginRes.body.challengeId, code }), verifyRes);
  return verifyRes.cookies.refreshToken;
}

test("3. refresh rotates: old token single-use; long-revoked replay revokes every session", async () => {
  const first = await loginAndGetCookie();

  // Rotate once.
  const r1 = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: first }), r1);
  assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
  assert.ok(r1.body.accessToken);
  const second = r1.cookies.refreshToken;
  assert.ok(second && second !== first, "rotated refresh cookie issued");

  // Old token replay within the race window: rejected, but NOT treated as theft.
  const r2 = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: first }), r2);
  assert.equal(r2.statusCode, 403);
  assert.equal(sessionRows.filter((s) => s.revokedAt === null).length, 1, "benign race keeps the new session");

  // New token rotates again fine.
  const r3 = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: second }), r3);
  assert.equal(r3.statusCode, 200);
  const third = r3.cookies.refreshToken;

  // Theft: replay a long-revoked token (> 30s window) → all sessions revoked.
  const oldSession = sessionRows.find((s) => s.refreshTokenHash === sha256Hex(first));
  oldSession.revokedAt = new Date(Date.now() - 60_000);
  const r4 = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: first }), r4);
  assert.equal(r4.statusCode, 403);
  assert.equal(
    sessionRows.filter((s) => s.revokedAt === null).length,
    0,
    "theft response revokes every active session"
  );

  // The newest token is dead too.
  const r5 = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: third }), r5);
  assert.equal(r5.statusCode, 403);
});

test("3b. logout revokes the session server-side", async () => {
  const cookie = await loginAndGetCookie();
  const res = mockRes();
  await authController.logout(mockReq({}, { refreshToken: cookie }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(sessionRows.filter((s) => s.revokedAt === null).length, 0);
  const after = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: cookie }), after);
  assert.equal(after.statusCode, 403, "logged-out token cannot refresh");
});

// ── 4. Password reset respects MFA + revokes sessions ────────────────────────

test("4. password reset: MFA-protected account must pass the second factor; success revokes all sessions", async () => {
  await loginAndGetCookie(); // one live session to be revoked later
  const resetToken = randomBytes(32).toString("hex"); // verifyPasswordReset requires a 64-hex token
  redisStore.set(`reset:${resetToken}`, USER.email!);

  // Without a second factor: blocked, password unchanged, session alive.
  const noMfa = mockRes();
  await authController.resetPassword(
    mockReq({ token: resetToken, newPassword: "new-secret-1", confirmPassword: "new-secret-1" }),
    noMfa
  );
  assert.equal(noMfa.statusCode, 403);
  assert.equal(noMfa.body.mfaRequired, true);
  assert.equal(sessionRows.filter((s) => s.revokedAt === null).length, 1, "failed attempt revokes nothing");
  const stillOld = await bcrypt.compare(PASSWORD, userRows[0].password);
  assert.equal(stillOld, true, "password unchanged without MFA");

  // With the second factor: reset applies and every session is revoked.
  const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
  const ok = mockRes();
  await authController.resetPassword(
    mockReq({ token: resetToken, newPassword: "new-secret-1", confirmPassword: "new-secret-1", mfaCode: code }),
    ok
  );
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  const isNew = await bcrypt.compare("new-secret-1", userRows[0].password);
  assert.equal(isNew, true, "password updated");
  assert.equal(sessionRows.filter((s) => s.revokedAt === null).length, 0, "all sessions revoked on reset");
  assert.equal(redisStore.has(`reset:${resetToken}`), false, "reset token consumed");
});

// ── 5. Agent MFA ──────────────────────────────────────────────────────────────

test("5. agent login: enrolled agent gets a challenge; completeAgentMfaLogin issues the session", async () => {
  const agentAuth = await import("../src/modules/agent/services/agent-auth.service.ts");
  const agentSessions: any[] = [];
  const agentRow = {
    id: "AG1",
    agentCode: "AG-TEST1",
    email: "agent@example.com",
    passwordHash: await bcrypt.hash("agent-pass", 4),
    status: "ACTIVE",
    tokenVersion: 3,
  };
  const agentMfaRow = {
    id: "AMFA1",
    agentId: agentRow.id,
    totpSecretEnc: encryptSecret(KNOWN_TOTP_SECRET),
    status: "ENABLED",
    enabledAt: new Date(),
    lastUsedAt: null,
  };
  (prisma.agentMfa as any).findUnique = async () => ({ ...agentMfaRow });
  (prisma.agentMfa as any).update = async ({ data }: any) => Object.assign(agentMfaRow, data);

  const fakeDb: any = {
    agent: {
      findUnique: async ({ where }: any) => (where.id === agentRow.id || where.email === agentRow.email ? { ...agentRow } : null),
      update: async () => ({}),
    },
    agentSession: {
      create: async ({ data, select }: any) => {
        const row = { id: `AS${agentSessions.length + 1}`, createdAt: new Date(), revokedAt: null, ...data };
        agentSessions.push(row);
        return select ? { id: row.id, expiresAt: row.expiresAt } : row;
      },
    },
  };
  const original = agentDb.prisma;
  agentDb.prisma = fakeDb;
  try {
    const login = await agentAuth.loginAgent(
      { identifier: agentRow.email, password: "agent-pass" },
      { ip: null, userAgent: null }
    );
    assert.equal(login.mfaRequired, true, "no agent tokens before MFA");
    assert.ok("challengeId" in login && login.challengeId);
    assert.equal(agentSessions.length, 0);

    const code = await totp.generateCurrentCode(KNOWN_TOTP_SECRET);
    const done = await agentAuth.completeAgentMfaLogin(
      { challengeId: (login as any).challengeId, code },
      { ip: null, userAgent: null }
    );
    assert.ok(done.accessToken);
    assert.ok(done.refreshToken);
    assert.equal(agentSessions.length, 1, "agent session created after MFA only");
    // Claims: sub = Agent.id, sid = session id, tv = tokenVersion (agent-token.service.ts)
    const { verifyAgentAccessToken } = await import("../src/modules/agent/services/agent-token.service.ts");
    const decoded = verifyAgentAccessToken(done.accessToken);
    assert.ok(decoded, "access token verifies with the agent secret/audience");
    assert.equal(decoded!.sub, agentRow.id);
    assert.equal(decoded!.tv, agentRow.tokenVersion, "tokenVersion preserved");

    // Wrong code path: 401, no session.
    const login2 = await agentAuth.loginAgent(
      { identifier: agentRow.email, password: "agent-pass" },
      { ip: null, userAgent: null }
    );
    await assert.rejects(
      agentAuth.completeAgentMfaLogin(
        { challengeId: (login2 as any).challengeId, code: "000000" },
        { ip: null, userAgent: null }
      ),
      /Invalid verification code/
    );
    assert.equal(agentSessions.length, 1, "no session on failed MFA");
  } finally {
    agentDb.prisma = original;
    (prisma.agentMfa as any).findUnique = async () => null;
  }
});

// ── 6. Rollout resilience ────────────────────────────────────────────────────

test("6. missing MFA tables (P2021, migration pending) degrade to pre-MFA behavior — login and refresh keep working", async () => {
  const p2021 = () => Object.assign(new Error("The table does not exist"), { code: "P2021" });
  (prisma.userMfa as any).findUnique = async () => { throw p2021(); };
  (prisma.authSession as any).create = async () => { throw p2021(); };
  (prisma.authSession as any).findUnique = async () => { throw p2021(); };

  // Login succeeds and still gets a working (unregistered, legacy) token.
  const res = mockRes();
  await authController.login(mockReq({ email: USER.email, password: PASSWORD }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.ok(res.body.accessToken);
  assert.ok(res.cookies.refreshToken);

  const rr = mockRes();
  await authController.refresh(mockReq({}, { refreshToken: res.cookies.refreshToken }), rr);
  assert.equal(rr.statusCode, 200, "legacy refresh works while the table is missing");

  // Restore stubs for other tests.
  (prisma.userMfa as any).findUnique = async () => (mfaEnabled ? { ...MFA_ROW } : null);
  (prisma.authSession as any).create = async ({ data, select }: any) => {
    const row = { id: `S${sessionRows.length + 1}`, createdAt: new Date(), revokedAt: null, ...data };
    sessionRows.push(row);
    return select ? { id: row.id } : row;
  };
  (prisma.authSession as any).findUnique = async ({ where }: any) =>
    sessionRows.find((s) => s.refreshTokenHash === where.refreshTokenHash) ?? null;
});
