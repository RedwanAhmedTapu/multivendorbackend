// src/modules/auth/mfa/totp.service.ts
// TOTP generation and verification (RFC 6238) via otplib v13.
//
// The plaintext secret only exists in memory between generation and
// encryption; callers must persist ONLY the encrypted form (UserMfa /
// AgentMfa.totpSecretEnc) and must never log or return it after enrollment.
import {
  TOTP,
  NobleCryptoPlugin,
  ScureBase32Plugin,
  generateSecret as otpGenerateSecret,
} from "otplib";
import QRCode from "qrcode";

const cryptoPlugin = new NobleCryptoPlugin();
const base32Plugin = new ScureBase32Plugin();

const ISSUER = process.env.MFA_TOTP_ISSUER || "FinixMart";

/** One 30-second step of clock-drift tolerance in each direction. */
const EPOCH_TOLERANCE_SECONDS = 30;

function buildTotp(secret: string): TOTP {
  return new TOTP({
    secret,
    crypto: cryptoPlugin,
    base32: base32Plugin,
    digits: 6,
    period: 30,
  });
}

/** Generate a new base32 TOTP secret (160-bit). */
export async function generateTotpSecret(): Promise<string> {
  return otpGenerateSecret({ crypto: cryptoPlugin, base32: base32Plugin });
}

/** Build the otpauth:// URL shown to authenticator apps. */
export function buildOtpauthUrl(accountLabel: string, secret: string): string {
  return buildTotp(secret).toURI({ issuer: ISSUER, label: accountLabel });
}

/** Render the otpauth URL as a PNG data URL for the enrollment wizard. */
export async function buildQrCodeDataUrl(otpauthUrl: string): Promise<string> {
  return QRCode.toDataURL(otpauthUrl, { margin: 1, width: 256 });
}

/**
 * Verify a 6-digit user-supplied code against the plaintext secret.
 * Returns false (never throws) for malformed input or mismatch.
 */
export async function verifyTotpCode(secret: string, code: string): Promise<boolean> {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;
  try {
    const result = await buildTotp(secret).verify(code, {
      epochTolerance: EPOCH_TOLERANCE_SECONDS,
    });
    return result.valid === true;
  } catch {
    return false;
  }
}

/** Test/dev helper: compute the current code for a secret. */
export async function generateCurrentCode(secret: string): Promise<string> {
  return buildTotp(secret).generate();
}
