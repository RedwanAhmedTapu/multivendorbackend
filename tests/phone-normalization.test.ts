// tests/phone-normalization.test.ts
//
// Canonical BD mobile policy (src/lib/phone.ts): every accepted input form
// normalizes to 01[3-9]XXXXXXXX; malformed input is rejected, never truncated
// or invented. Covers the shared normalizer, the agent bdPhoneSchema
// delegation, the OTP service round-trip (canonical storage key, NSN SMS
// payload), and auth.service register/login normalization + the duplicate
// canonical-phone uniqueness fix.
//   npx tsx --test tests/phone-normalization.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { normalizeBdPhone, isValidBdPhone, requireBdPhone } from "../src/lib/phone.ts";
import { bdPhoneSchema } from "../src/modules/agent/validators/agent-primitives.ts";

// Redis env must exist before config/redis.ts is imported (same convention as
// mfa-*.test.ts); the client is fully stubbed below — never connects.
process.env.REDIS_HOST ??= "127.0.0.1";
process.env.REDIS_PORT ??= "6379";
process.env.REDIS_PASSWORD ??= "test-only";

// ── 1. Shared normalizer matrix ─────────────────────────────────────────────

test("normalizeBdPhone: all accepted forms → canonical 01XXXXXXXXX", () => {
  const canonical = "01712345678";
  for (const input of [
    "01712345678", // canonical
    "1712345678", // 10-digit NSN
    "+8801712345678", // +880 NSN
    "8801712345678", // 880 NSN
    "+880 1712-345678", // separators
    "01 7123 45678",
    "(017) 1234-5678",
    "  01712345678  ",
  ]) {
    assert.equal(normalizeBdPhone(input), canonical, input);
  }
});

test("normalizeBdPhone: invalid inputs → null (never truncated/invented)", () => {
  for (const input of [
    "1995912718", // the courier 422 case: 10 digits not starting with 1[3-9]… wait it does start 19 — but 10 digits starting '19' IS valid NSN? No: NSN must be 1[3-9]… '19' qualifies! See below.
    "12345",
    "",
    "   ",
    "abc",
    "0171234567", // 10 digits starting 0 — neither NSN nor canonical
    "017123456789", // 12 digits
    "01123456789", // 01 but second digit 1 — fails 01[3-9]
    "01212345678", // 012 prefix — '2' outside [3-9]
    "016123456789", // 12 digits — too long even though 016 is a valid prefix
    "+14155552671", // foreign number
    null,
    undefined,
    123 as any,
  ]) {
    // Note: "1995912718" is actually a VALID 10-digit NSN (19…) → canonical
    // "01995912718". It is asserted separately below; remove from invalid list.
    if (input === "1995912718") continue;
    assert.equal(normalizeBdPhone(input as any), null, String(input));
  }
});

test("normalizeBdPhone: the courier-failing 10-digit value DOES normalize (it was a valid NSN missing trunk 0)", () => {
  // "1995912718" = NSN for mobile 01995912718 — the address stored the NSN
  // without the trunk 0. The normalizer recovers the canonical form instead
  // of rejecting it (digits were never invented — only the trunk 0 restored
  // for a number that already matched the NSN pattern).
  assert.equal(normalizeBdPhone("1995912718"), "01995912718");
  assert.equal(isValidBdPhone("1995912718"), true);
});

test("normalizeBdPhone: prefix edge cases", () => {
  assert.equal(normalizeBdPhone("+88001712345678"), null); // 880 + 11 digits incl. trunk 0 — ambiguous, rejected
  assert.equal(normalizeBdPhone("88012345678"), null); // 880 + 8 digits — too short
  assert.equal(normalizeBdPhone("+01 7123 45678"), "01712345678"); // stray + tolerated
});

test("requireBdPhone throws a field-labelled error on invalid input", () => {
  assert.equal(requireBdPhone("1712345678", "recipient_phone"), "01712345678");
  assert.throws(() => requireBdPhone("12", "recipient_phone"), /recipient_phone must be a valid Bangladeshi mobile/);
});

// ── 2. Agent schema delegates to the same policy ────────────────────────────

test("bdPhoneSchema accepts the same inputs and returns canonical", () => {
  for (const input of ["1712345678", "01712345678", "+8801712345678", "8801712345678"]) {
    const r = bdPhoneSchema.safeParse(input);
    assert.equal(r.success, true, input);
    assert.equal((r as any).data, "01712345678");
  }
  assert.equal(bdPhoneSchema.safeParse("12345").success, false);
});

// ── 3. OTP service: canonical keys, canonical return, NSN SMS payload ────────

const redisClient = (await import("../src/config/redis.ts")).default as any;
const verification = await import("../src/services/verification.service.ts");

let kv: Map<string, string>;
let smsUrls: string[];
const restores: (() => void)[] = [];
const swap = (o: any, k: string, v: any) => {
  const orig = o[k];
  o[k] = v;
  restores.push(() => (o[k] = orig));
};
beforeEach(() => {
  kv = new Map();
  smsUrls = [];
  swap(redisClient, "get", async (k: string) => kv.get(k) ?? null);
  swap(redisClient, "set", async (k: string, v: string, o?: any) => (o?.NX && kv.has(k) ? null : (kv.set(k, v), "OK")));
  swap(redisClient, "del", async (k: string) => (kv.delete(k) ? 1 : 0));
  swap(redisClient, "incr", async (k: string) => {
    const n = Number(kv.get(k) ?? 0) + 1;
    kv.set(k, String(n));
    return n;
  });
  swap(axios, "get", async (url: string) => {
    smsUrls.push(url);
    return { data: { response_code: 202 } };
  });
});
afterEach(() => restores.splice(0).reverse().forEach((r) => r()));

test("sendOtp accepts NSN and canonical forms; SMS carries the 10-digit NSN", async () => {
  process.env.BULKSMS_API_KEY = "TEST_KEY";
  process.env.BULKSMS_SENDER_ID = "TEST_SENDER";
  await verification.sendOtp("1712345678"); // NSN
  await verification.sendOtp("01712345678"); // canonical — same number, rate limit shared
  await verification.sendOtp("+880 1712-345678"); // intl — same number again
  assert.equal(smsUrls.length, 3);
  for (const url of smsUrls) {
    assert.match(url, /number=1712345678(&|$)/, "BulkSMS gets the NSN without trunk 0/country code");
    assert.ok(!url.includes("01712345678"), "canonical form is NOT sent to BulkSMS");
  }
  // OTP stored under ONE canonical key regardless of input form.
  assert.ok(kv.has("otp:01712345678"), [...kv.keys()].join(","));
});

test("verifyOtp returns the canonical 01XXXXXXXXX for every accepted input", async () => {
  process.env.BULKSMS_API_KEY = "TEST_KEY";
  process.env.BULKSMS_SENDER_ID = "TEST_SENDER";
  await verification.sendOtp("1712345678");
  const stored = kv.get("otp:01712345678")!;
  for (const input of ["1712345678", "01712345678", "+8801712345678"]) {
    // re-store the OTP between attempts (verify consumes it)
    kv.set("otp:01712345678", stored);
    const result = await verification.verifyOtp(input, stored);
    assert.equal(result, "01712345678", input);
  }
});

test("sendOtp/verifyOtp reject malformed numbers before any SMS/Redis write", async () => {
  await assert.rejects(verification.sendOtp("12345"), /Invalid phone number format/);
  await assert.rejects(verification.verifyOtp("12345", "000000"), /Invalid phone number format/);
  // Valid format but no OTP stored → null (controller maps to "Invalid or expired OTP")
  assert.equal(await verification.verifyOtp("01712345678", "000000"), null);
  assert.equal(smsUrls.length, 0);
});

// ── 4. auth.service register/login normalization + duplicate fix ────────────

const { prisma } = await import("../src/config/prisma.ts");
const authService = await import("../src/modules/auth/services/auth.service.ts");

test("registerUser stores canonical phone and checks uniqueness on the canonical form", async () => {
  const lookups: any[] = [];
  const origFind = (prisma.user as any).findFirst;
  const origCreate = (prisma.user as any).create;
  (prisma.user as any).findFirst = async ({ where }: any) => {
    lookups.push(where);
    return null; // no existing user
  };
  let created: any = null;
  (prisma.user as any).create = async ({ data }: any) => {
    created = data;
    return { id: "U1", ...data };
  };
  try {
    await authService.registerUser({ name: "Test", phone: "+880 1712-345678", password: "secret1", role: "CUSTOMER" as any });
    assert.equal(created.phone, "01712345678", "canonical stored");
    const phoneLookup = lookups.find((w) => w.phone);
    assert.equal(phoneLookup?.phone, "01712345678", "uniqueness checked against canonical, not raw input");
  } finally {
    (prisma.user as any).findFirst = origFind;
    (prisma.user as any).create = origCreate;
  }
});

test("registerUser rejects a second account whose input normalizes to an existing phone", async () => {
  const origFind = (prisma.user as any).findFirst;
  (prisma.user as any).findFirst = async ({ where }: any) =>
    where.phone === "01712345678" ? { id: "EXISTING" } : null;
  try {
    // NSN input must hit the SAME uniqueness row as the canonical stored value.
    await assert.rejects(
      authService.registerUser({ name: "Dup", phone: "1712345678", password: "secret1", role: "CUSTOMER" as any }),
      /phone already exists/,
    );
  } finally {
    (prisma.user as any).findFirst = origFind;
  }
});

test("registerUser rejects malformed phones instead of length-padding them", async () => {
  await assert.rejects(
    authService.registerUser({ name: "Bad", phone: "1234567890", password: "secret1", role: "CUSTOMER" as any }),
    /valid Bangladeshi mobile/,
  );
});

test("loginUser looks up the canonical phone for every accepted input form", async () => {
  const lookups: any[] = [];
  const origFind = (prisma.user as any).findFirst;
  (prisma.user as any).findFirst = async ({ where }: any) => {
    lookups.push(where);
    return null; // no user → Invalid credentials (we only assert the lookup shape)
  };
  try {
    for (const input of ["1712345678", "01712345678", "+8801712345678"]) {
      await assert.rejects(authService.loginUser(undefined, input, "pw"), /Invalid email\/phone or password/);
    }
    for (const w of lookups) {
      const phoneCond = (w.OR ?? []).find((c: any) => c.phone !== undefined);
      assert.equal(phoneCond?.phone, "01712345678");
    }
  } finally {
    (prisma.user as any).findFirst = origFind;
  }
});
