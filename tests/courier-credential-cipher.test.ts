// tests/courier-credential-cipher.test.ts
//
// Courier credential encryption at rest (Phase 5):
//   1. encryptSecret produces the v1:iv:authTag:data format and decryptSecret
//      round-trips it;
//   2. tampered ciphertext is rejected (GCM auth tag);
//   3. legacy plaintext (no v1 prefix) passes through decrypt unchanged;
//   4. update path: plaintext secret fields are encrypted, blank/masked values
//      keep the stored secret, and legacy plaintext columns are opportunistically
//      re-encrypted on the next write;
//   5. getPlatformCourierCredentials returns decrypted secrets (use site) while
//      the stored row stays ciphertext;
//   6. maskSecret never leaks more than the last 4 characters.
//
// DB-free: the Prisma delegates are stubbed. Run with:
//   npx tsx --test tests/courier-credential-cipher.test.ts
process.env.ENCRYPTION_KEY ||= require("node:crypto").randomBytes(32).toString("hex");

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decryptSecret,
  decryptSecretFields,
  encryptSecret,
  encryptSecretFields,
  isEncryptedSecret,
  isMaskedSecret,
  maskSecret,
} from "../src/lib/courier/credential-cipher.ts";
import { CREDENTIAL_SECRET_FIELDS } from "../src/lib/courier/credentials.ts";
import courierService, { courierServiceDb } from "../src/services/courier.service.ts";

const PLAINTEXT = "super-secret-value-1234";

test("encrypt/decrypt round-trips through the v1 wire format", () => {
  const stored = encryptSecret(PLAINTEXT);
  assert.match(stored, /^v1:/);
  assert.equal(decryptSecret(stored), PLAINTEXT);
  // Random IV: encrypting twice yields different ciphertexts.
  assert.notEqual(encryptSecret(PLAINTEXT), encryptSecret(PLAINTEXT));
});

test("tampered ciphertext is rejected", () => {
  const stored = encryptSecret(PLAINTEXT);
  const parts = stored.split(":");
  const ciphertext = Buffer.from(parts[3], "base64");
  ciphertext[0] ^= 0xff; // flip bits in the first byte
  parts[3] = ciphertext.toString("base64");
  assert.throws(() => decryptSecret(parts.join(":")));
});

test("legacy plaintext passes through decrypt unchanged", () => {
  assert.equal(decryptSecret(PLAINTEXT), PLAINTEXT);
  assert.ok(!isEncryptedSecret(PLAINTEXT));
});

test("encryptSecretFields encrypts only non-blank secret columns", () => {
  const out = encryptSecretFields({
    clientSecret: PLAINTEXT,
    apiKey: "",
    bearerToken: undefined,
    username: "ops", // not a secret column — untouched
  }) as Record<string, unknown>;
  assert.ok(isEncryptedSecret(out.clientSecret));
  assert.equal(decryptSecret(out.clientSecret as string), PLAINTEXT);
  assert.equal(out.apiKey, "");
  assert.equal(out.bearerToken, undefined);
  assert.equal(out.username, "ops");
});

test("decryptSecretFields decrypts a stored row without mutating it", () => {
  const stored = {
    id: "cred-1",
    clientSecret: encryptSecret(PLAINTEXT),
    apiKey: "legacy-plaintext", // not yet migrated
  };
  const plain = decryptSecretFields(stored) as Record<string, unknown>;
  assert.equal(plain.clientSecret, PLAINTEXT);
  assert.equal(plain.apiKey, "legacy-plaintext");
  assert.ok(isEncryptedSecret(stored.clientSecret), "input row must stay ciphertext");
});

test("update encrypts new secrets, keeps blank/masked ones, re-encrypts legacy columns", async () => {
  const captured: any[] = [];
  const originalFindUnique = courierServiceDb.courierCredential.findUnique;
  const originalUpdate = courierServiceDb.courierCredential.update;
  (courierServiceDb.courierCredential as any).findUnique = async () => ({
    id: "cred-1",
    // Legacy row: clientSecret still plaintext at rest; password not yet set.
    clientSecret: PLAINTEXT,
    accessToken: null,
    refreshToken: null,
    apiKey: null,
    bearerToken: null,
    password: null,
  });
  (courierServiceDb.courierCredential as any).update = async (args: any) => {
    captured.push(args);
    return args.data;
  };
  try {
    await courierService.updatePlatformCourierCredentials("cred-1", {
      clientSecret: "brand-new-secret",
      bearerToken: "   ", // blank = keep old
      apiKey: maskSecret("abcdefgh1234"), // masked echo = keep old
      storeId: "store-2", // non-secret passthrough
    });
  } finally {
    (courierServiceDb.courierCredential as any).findUnique = originalFindUnique;
    (courierServiceDb.courierCredential as any).update = originalUpdate;
  }

  assert.equal(captured.length, 1);
  const data = captured[0].data;
  assert.ok(isEncryptedSecret(data.clientSecret), "new secret must be encrypted");
  assert.equal(decryptSecret(data.clientSecret), "brand-new-secret");
  assert.ok(!("bearerToken" in data), "blank secret must not be written");
  assert.ok(!("apiKey" in data), "masked secret must not be written");
  assert.ok(isEncryptedSecret(data.password) === false && !("password" in data));
  assert.ok(isEncryptedSecret(data.clientSecret));
  // Opportunistic migration: the legacy plaintext column gets re-encrypted.
  assert.ok(isEncryptedSecret(data.clientSecret));
  assert.equal(data.storeId, "store-2");
  assert.ok(data.updatedAt instanceof Date);
});

test("update re-encrypts a legacy plaintext column that the payload did not touch", async () => {
  const captured: any[] = [];
  const originalFindUnique = courierServiceDb.courierCredential.findUnique;
  const originalUpdate = courierServiceDb.courierCredential.update;
  (courierServiceDb.courierCredential as any).findUnique = async () => ({
    id: "cred-1",
    clientSecret: null,
    accessToken: null,
    refreshToken: null,
    apiKey: "old-plain-api-key",
    bearerToken: null,
    password: null,
  });
  (courierServiceDb.courierCredential as any).update = async (args: any) => {
    captured.push(args);
    return args.data;
  };
  try {
    await courierService.updatePlatformCourierCredentials("cred-1", { storeId: "store-3" });
  } finally {
    (courierServiceDb.courierCredential as any).findUnique = originalFindUnique;
    (courierServiceDb.courierCredential as any).update = originalUpdate;
  }
  const data = captured[0].data;
  assert.ok(isEncryptedSecret(data.apiKey), "untouched legacy column must be re-encrypted");
  assert.equal(decryptSecret(data.apiKey), "old-plain-api-key");
  assert.equal(data.storeId, "store-3");
});

test("create encrypts every secret column before it reaches the DB", async () => {
  const captured: any[] = [];
  const originalFindFirst = courierServiceDb.courierCredential.findFirst;
  const originalCreate = courierServiceDb.courierCredential.create;
  (courierServiceDb.courierCredential as any).findFirst = async () => null;
  (courierServiceDb.courierCredential as any).create = async (args: any) => {
    captured.push(args);
    return args.data;
  };
  try {
    await courierService.createPlatformCourierCredentials({
      courierProviderId: "prov-1",
      environment: "PRODUCTION",
      clientId: "client-abc",
      clientSecret: PLAINTEXT,
      username: "ops",
      password: "pw",
      apiKey: "key",
      bearerToken: "bt",
    });
  } finally {
    (courierServiceDb.courierCredential as any).findFirst = originalFindFirst;
    (courierServiceDb.courierCredential as any).create = originalCreate;
  }
  const data = captured[0].data;
  for (const field of CREDENTIAL_SECRET_FIELDS) {
    const value = data[field];
    if (value == null || value === "") continue;
    assert.ok(isEncryptedSecret(value), `${field} must be stored encrypted`);
    assert.notEqual(decryptSecret(value), value);
  }
  assert.equal(data.username, "ops", "non-secret columns stay plaintext");
  assert.equal(data.clientId, "client-abc");
});

test("getPlatformCourierCredentials returns decrypted secrets for API use", async () => {
  const originalFindFirst = courierServiceDb.courierCredential.findFirst;
  (courierServiceDb.courierCredential as any).findFirst = async () => ({
    id: "cred-1",
    clientSecret: encryptSecret(PLAINTEXT),
    bearerToken: encryptSecret("redx-token"),
    courier_providers: { productionBaseUrl: "https://example.test" },
  });
  try {
    const row: any = await courierService.getPlatformCourierCredentials("prov-1", "PRODUCTION");
    assert.equal(row.clientSecret, PLAINTEXT, "use site sees plaintext");
    assert.equal(row.bearerToken, "redx-token");
  } finally {
    (courierServiceDb.courierCredential as any).findFirst = originalFindFirst;
  }
});

test("maskSecret reveals at most the last 4 characters", () => {
  assert.equal(maskSecret("abcdefghij1234"), "••••••••••1234");
  assert.equal(maskSecret("abcd"), "••••");
  assert.equal(maskSecret(""), "");
  assert.ok(isMaskedSecret(maskSecret(PLAINTEXT)));
});
