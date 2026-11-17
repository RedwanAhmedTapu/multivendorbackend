// tests/mfa-core.test.ts
//
// MFA core units: TOTP, AES-256-GCM secret encryption, recovery codes,
// the Redis challenge store and the enforcement policy.
// All persistence is stubbed in-memory — no database, no Redis server.
//   npx tsx --test tests/mfa-core.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

// Fail-closed env must exist before the modules under test are imported.
process.env.MFA_SECRET_ENCRYPTION_KEY = randomBytes(32).toString("hex");
process.env.MFA_TOTP_ISSUER = "FinixMart-Test";
// redis.ts validates these at import; the client methods are stubbed below,
// so the values are never used to connect.
process.env.REDIS_HOST ??= "127.0.0.1";
process.env.REDIS_PORT ??= "6379";
process.env.REDIS_PASSWORD ??= "test-only";

// ── In-memory Redis stub (method swap on the shared client) ────────────────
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

// ── In-memory Prisma stubs ──────────────────────────────────────────────────
const { prisma } = await import("../src/config/prisma.ts");
const recoveryRows: any[] = [];
let settingRows = new Map<string, any>();
(prisma.mfaRecoveryCode as any).deleteMany = async ({ where }: any) => {
  for (let i = recoveryRows.length - 1; i >= 0; i--) {
    if (recoveryRows[i].userId === where.userId) recoveryRows.splice(i, 1);
  }
  return { count: 0 };
};
(prisma.mfaRecoveryCode as any).createMany = async ({ data }: any) => {
  recoveryRows.push(...data.map((d: any) => ({ usedAt: null, ...d })));
  return { count: data.length };
};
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
(prisma.mfaRecoveryCode as any).count = async ({ where }: any) =>
  recoveryRows.filter((r) => r.userId === where.userId && r.usedAt === null).length;
(prisma.$transaction as any) = async (fn: any) => fn(prisma);
(prisma.setting as any).findUnique = async ({ where }: any) => settingRows.get(where.key) ?? null;
(prisma.setting as any).upsert = async ({ where, create, update }: any) => {
  const row = settingRows.get(where.key) ?? create;
  settingRows.set(where.key, { ...row, ...update });
  return row;
};

const cryptoUtil = await import("../src/modules/auth/mfa/mfa-crypto.util.ts");
const totp = await import("../src/modules/auth/mfa/totp.service.ts");
const recovery = await import("../src/modules/auth/mfa/recovery-code.service.ts");
const challenge = await import("../src/modules/auth/mfa/mfa-challenge.service.ts");
const policy = await import("../src/modules/auth/mfa/mfa-policy.service.ts");

// ── 1. Secret encryption ────────────────────────────────────────────────────

test("1. TOTP secrets are AES-256-GCM encrypted at rest — roundtrip, no plaintext, tamper-evident", () => {
  const secret = "JBSWY3DPEHPK3PXP";
  const blob = cryptoUtil.encryptSecret(secret);
  assert.notEqual(blob, secret);
  assert.ok(!blob.includes(secret), "ciphertext must not contain the secret");
  assert.equal(blob.split(".").length, 3, "iv.tag.ciphertext format");
  assert.equal(cryptoUtil.decryptSecret(blob), secret);
  // A second encryption produces a different blob (random IV).
  assert.notEqual(cryptoUtil.encryptSecret(secret), blob);
  // Tampering with the ciphertext fails the GCM auth tag check.
  const parts = blob.split(".");
  const tampered = [parts[0], parts[1], Buffer.from("AA" + parts[2].slice(2), "base64url").toString("base64url")].join(".");
  assert.throws(() => cryptoUtil.decryptSecret(tampered));
});

// ── 2. TOTP ─────────────────────────────────────────────────────────────────

test("2. TOTP: generated secret produces verifiable 6-digit codes; wrong and malformed codes fail", async () => {
  const secret = await totp.generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/, "160-bit base32 secret");
  const uri = totp.buildOtpauthUrl("user@example.com", secret);
  assert.ok(uri.startsWith("otpauth://totp/FinixMart-Test:user%40example.com"), uri);
  assert.ok(uri.includes(`secret=${secret}`));

  const current = await totp.generateCurrentCode(secret);
  assert.match(current, /^\d{6}$/);
  assert.equal(await totp.verifyTotpCode(secret, current), true);
  assert.equal(await totp.verifyTotpCode(secret, "000000"), false);
  assert.equal(await totp.verifyTotpCode(secret, "not-a-code"), false);
  assert.equal(await totp.verifyTotpCode(secret, "12345"), false);
  assert.equal(await totp.verifyTotpCode(secret, ""), false);
});

// ── 3. Recovery codes ───────────────────────────────────────────────────────

test("3. recovery codes: 10 issued, only SHA-256 hashes stored, strictly single-use, regeneration replaces", async () => {
  const userId = "U-recovery";
  const codes = await recovery.regenerateRecoveryCodes("user", userId);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10, "all unique");
  for (const c of codes) assert.match(c, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  for (const row of recoveryRows) {
    assert.match(row.codeHash, /^[0-9a-f]{64}$/, "stored as SHA-256 hex");
    assert.ok(!codes.includes(row.codeHash), "plaintext never stored");
  }
  assert.equal(await recovery.countRemainingRecoveryCodes("user", userId), 10);

  assert.equal(await recovery.consumeRecoveryCode("user", userId, codes[0]), true);
  assert.equal(await recovery.consumeRecoveryCode("user", userId, codes[0]), false, "single use");
  assert.equal(await recovery.consumeRecoveryCode("user", userId, codes[1].toUpperCase()), true, "case-insensitive");
  assert.equal(await recovery.consumeRecoveryCode("user", userId, "aaaa-bbbb-cccc"), false);
  assert.equal(await recovery.countRemainingRecoveryCodes("user", userId), 8);

  const fresh = await recovery.regenerateRecoveryCodes("user", userId);
  assert.equal(await recovery.countRemainingRecoveryCodes("user", userId), 10);
  assert.equal(await recovery.consumeRecoveryCode("user", userId, codes[2]), false, "old set voided");
  assert.equal(await recovery.consumeRecoveryCode("user", userId, fresh[0]), true);
});

// ── 4. Login challenge store ────────────────────────────────────────────────

test("4. login challenges: single-use consume, attempt cap burns the challenge", async () => {
  const payload = { kind: "user" as const, subjectId: "U1", purpose: "login" as const, enrollmentRequired: false };
  const id = await challenge.createChallenge(payload);
  assert.deepEqual(await challenge.getChallenge(id), payload);
  assert.equal(await challenge.getChallenge("does-not-exist"), null);
  assert.equal(await challenge.getChallenge("x".repeat(100)), null, "oversized id rejected");

  // Failed attempts counted; cap burns the challenge.
  for (let i = 0; i < 4; i++) assert.equal(await challenge.registerFailedAttempt(id), false);
  assert.equal(await challenge.registerFailedAttempt(id), true, "5th failure burns it");
  assert.equal(await challenge.getChallenge(id), null, "burned challenge is gone");

  const id2 = await challenge.createChallenge(payload);
  assert.deepEqual(await challenge.consumeChallenge(id2), payload);
  assert.equal(await challenge.consumeChallenge(id2), null, "consumed challenge cannot be replayed");
});

// ── 5. Enforcement policy ───────────────────────────────────────────────────

test("5. policy: defaults are optional; enforcement is computed from DB role only", async () => {
  settingRows = new Map();
  const defaults = await policy.getMfaPolicy();
  assert.deepEqual(defaults, {
    enforceAdmin: false,
    enforcePlatformEmployee: false,
    enforceVendorOwner: false,
    emailOtpFallbackEnabled: false,
    enrollmentGraceDays: 0,
  });

  const enforced: policy.MfaPolicy = {
    ...defaults,
    enforceAdmin: true,
    enforcePlatformEmployee: true,
    enforceVendorOwner: true,
  };
  assert.equal(policy.isMfaEnforcedFor(enforced, { role: "ADMIN", vendorId: null }), true);
  assert.equal(policy.isMfaEnforcedFor(enforced, { role: "EMPLOYEE", vendorId: null, employeeVendorId: null }), true, "platform staff");
  assert.equal(policy.isMfaEnforcedFor(enforced, { role: "EMPLOYEE", vendorId: null, employeeVendorId: "V1" }), false, "vendor staff not policy-enforced");
  assert.equal(policy.isMfaEnforcedFor(enforced, { role: "VENDOR", vendorId: "V1" }), true, "vendor owner");
  assert.equal(policy.isMfaEnforcedFor(enforced, { role: "CUSTOMER", vendorId: null }), false);

  // Sanitization: junk input degrades to safe defaults, nothing truthy-string leaks in.
  const saved = await policy.saveMfaPolicy({
    enforceAdmin: "yes" as any,
    enforcePlatformEmployee: 1 as any,
    enforceVendorOwner: true,
    emailOtpFallbackEnabled: false,
    enrollmentGraceDays: -5,
  });
  assert.equal(saved.enforceAdmin, false, "non-boolean coerced to false");
  assert.equal(saved.enforceVendorOwner, true);
  assert.equal(saved.enrollmentGraceDays, 0, "out-of-range days reset");
});
