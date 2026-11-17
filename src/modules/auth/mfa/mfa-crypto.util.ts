// src/modules/auth/mfa/mfa-crypto.util.ts
// AES-256-GCM encryption for TOTP secrets at rest.
//
// Fail-closed: a missing or malformed MFA_SECRET_ENCRYPTION_KEY must crash
// startup, never silently fall back to a default key. The key is a 32-byte
// value supplied as 64 hex chars (generate with: openssl rand -hex 32).
//
// Output format: "<iv>.<authTag>.<ciphertext>" — all base64url, so the blob
// is safe to store in a TEXT column and contains no secrets in plaintext.
import crypto from "crypto";

const KEY_HEX = process.env.MFA_SECRET_ENCRYPTION_KEY;

if (!KEY_HEX || !/^[0-9a-fA-F]{64}$/.test(KEY_HEX)) {
  throw new Error(
    "MFA_SECRET_ENCRYPTION_KEY is required and must be 64 hex characters (32 bytes). " +
      "Generate one with: openssl rand -hex 32. Never hardcode it in source code."
  );
}

const KEY = Buffer.from(KEY_HEX, "hex");

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12); // 96-bit nonce, recommended for GCM
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSecret(blob: string): string {
  const parts = blob.split(".");
  if (parts.length !== 3) throw new Error("Malformed encrypted secret");
  const [ivB64, tagB64, ctB64] = parts;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    KEY,
    Buffer.from(ivB64, "base64url")
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ctB64, "base64url")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/** SHA-256 hex digest — used for recovery codes and refresh-token hashes. */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time string comparison for hash/secret equality checks. */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
