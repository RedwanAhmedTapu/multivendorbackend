// src/lib/courier/credential-cipher.ts
//
// ONE common cipher for every CourierCredential secret column
// (clientSecret, accessToken, refreshToken, apiKey, bearerToken, password).
// AES-256-GCM, authenticated encryption — tampering with stored ciphertext is
// detected, not just decrypted into garbage.
//
// Wire format per column: "v1:<iv b64>:<authTag b64>:<ciphertext b64>".
// A value WITHOUT the v1 prefix is treated as LEGACY PLAINTEXT and returned
// as-is by decryptSecret(); it is re-encrypted on the next write that touches
// that row (see the opportunistic re-encrypt in courier.service).
//
// Master key comes from ENV, never from code or the DB:
//   ENCRYPTION_KEY=<64 hex chars = 32 bytes>
// Generate one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
//
// Fail-closed: a missing/malformed key throws AT USE TIME, so the server
// boots but any credential write/read that needs the cipher errors loudly
// instead of silently storing plaintext.
//
// Never log anything that passes through here.

import crypto from "node:crypto";
import { CREDENTIAL_SECRET_FIELDS } from "./credentials.ts";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // recommended for GCM
const FORMAT_VERSION = "v1";
const PREFIX = `${FORMAT_VERSION}:`;

function loadMasterKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex) {
    throw new Error(
      "ENCRYPTION_KEY is not set. Generate one with: " +
        'node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))" ' +
        "and set it in your environment (never commit it).",
    );
  }
  const key = Buffer.from(hex, "hex");
  if (key.length !== 32) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars).");
  }
  return key;
}

/** True when a stored value is ciphertext produced by encryptSecret(). */
export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/**
 * The masked form a value takes in UI/responses: only the last 4 characters
 * survive ("••••••••abcd"). Never reconstructs the plaintext.
 */
export function maskSecret(value: unknown): string {
  const str = String(value ?? "");
  if (str.length === 0) return "";
  return str.length <= 4 ? "••••" : `${"•".repeat(Math.max(str.length - 4, 4))}${str.slice(-4)}`;
}

/** A value the UI echoed back without editing (a mask round-trip). */
export function isMaskedSecret(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("•");
}

export function encryptSecret(plaintext: string): string {
  const key = loadMasterKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [FORMAT_VERSION, iv.toString("base64"), authTag.toString("base64"), ciphertext.toString("base64")].join(":");
}

/**
 * Decrypts a stored column value. Legacy plaintext (no v1 prefix) passes
 * through unchanged so existing rows keep working until they are re-written.
 * Throws on tampered ciphertext or a wrong key.
 */
export function decryptSecret(stored: string): string {
  if (!isEncryptedSecret(stored)) return stored;
  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) {
    throw new Error("Unrecognized credential ciphertext format.");
  }
  const [, ivB64, authTagB64, ciphertextB64] = parts;
  const key = loadMasterKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(authTagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextB64, "base64")), decipher.final()]).toString("utf8");
}

/** Encrypts every non-blank secret field of a row-copy (create path). */
export function encryptSecretFields<T extends Record<string, any>>(row: T): T {
  const out: any = { ...row };
  for (const field of CREDENTIAL_SECRET_FIELDS) {
    const value = out[field];
    if (typeof value === "string" && value.length > 0 && !isEncryptedSecret(value)) {
      out[field] = encryptSecret(value);
    }
  }
  return out;
}

/**
 * Decrypts every encrypted secret field of a row-copy (use-site path).
 * Legacy plaintext fields pass through as-is. Never mutates the input row.
 */
export function decryptSecretFields<T extends Record<string, any> | null | undefined>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const out: any = { ...row };
  for (const field of CREDENTIAL_SECRET_FIELDS) {
    const value = out[field];
    if (isEncryptedSecret(value)) {
      out[field] = decryptSecret(value);
    }
  }
  return out;
}
