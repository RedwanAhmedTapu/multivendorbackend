// src/lib/storage-file-key.ts
//
// The single place where a *client-supplied* image reference becomes an
// *object key we are willing to act on*.
//
// Three shapes exist in the wild, and all three must map to the same key:
//   1. A bare R2 key, as stored in StorageFile.r2Url:
//        vendors/<vendorId>/productimages/172...-name.jpg
//   2. A full CDN URL, as stored in decoration config JSON:
//        https://cdn.finixmart.com/vendors/<vendorId>/productimages/172...-name.jpg
//   3. A path-only URL:
//        /vendors/<vendorId>/productimages/172...-name.jpg
//
// Normalisation rules (deliberately strict — every one of these is a way an
// attacker would try to escape the vendor prefix):
//   • only the `vendors/<id>/…` namespace is accepted;
//   • `..`, `.`, `//`, backslashes, encoded traversal (%2e, %2f) and control
//     characters are rejected outright rather than "cleaned up";
//   • query strings and fragments are stripped (R2 presigned URLs);
//   • the key must belong to the vendor that is asking — checked by the
//     caller with `keyBelongsToVendor`, never assumed here.
//
// This module is pure: no DB, no env, no I/O. It is the only function allowed
// to produce a key for a delete request.

/** Canonical prefix for every vendor-uploaded object. */
export const VENDOR_KEY_PREFIX = "vendors/";

/** Hosts an absolute URL may use to be considered ours. */
function allowedHosts(): string[] {
  const hosts = new Set<string>();
  const pub = process.env.R2_PUBLIC_DOMAIN?.trim();
  if (pub) {
    try {
      hosts.add(new URL(pub).host.toLowerCase());
    } catch {
      /* ignore malformed env */
    }
  }
  const endpoint = process.env.R2_ENDPOINT?.trim();
  if (endpoint) {
    try {
      hosts.add(new URL(endpoint).host.toLowerCase());
    } catch {
      /* ignore malformed env */
    }
  }
  // Cloudflare public r2.dev dev host, used before a custom domain exists.
  hosts.add("pub.r2.dev");
  return [...hosts];
}

export class InvalidObjectKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidObjectKeyError";
  }
}

/**
 * Normalise any accepted reference shape to a canonical object key.
 * Returns null when the value is empty or cannot be parsed at all.
 * Throws InvalidObjectKeyError when the value parses but is unsafe.
 */
export function normalizeObjectKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;

  // Strip query + fragment (presigned URL parameters, cache busters).
  value = value.split("#")[0].split("?")[0];

  // Absolute URL → path. Reject foreign hosts: a URL pointing at another
  // bucket/domain must never be treated as one of our objects.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new InvalidObjectKeyError("Malformed URL");
    }
    const hosts = allowedHosts();
    const host = url.host.toLowerCase();
    if (!hosts.includes(host)) {
      // Endpoint-style URLs carry the bucket in the path:
      //   https://<account>.r2.cloudflarestorage.com/<bucket>/vendors/…
      const bucket = process.env.R2_BUCKET_NAME?.trim();
      const looksLikeR2Endpoint = host.endsWith(".r2.cloudflarestorage.com");
      if (!looksLikeR2Endpoint) {
        throw new InvalidObjectKeyError(`Unexpected image host: ${host}`);
      }
      if (bucket && url.pathname.startsWith(`/${bucket}/`)) {
        value = url.pathname.slice(bucket.length + 1);
      } else {
        value = url.pathname;
      }
    } else {
      value = url.pathname;
    }
  }

  // Decode percent-encoding ONCE so %2e%2e / %2f cannot hide traversal.
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new InvalidObjectKeyError("Malformed percent-encoding in object key");
  }

  // Leading slashes: "/vendors/…" is the same object as "vendors/…".
  decoded = decoded.replace(/^\/+/, "");

  if (decoded.includes("\\")) throw new InvalidObjectKeyError("Backslash in object key");
  if (decoded.includes("//")) throw new InvalidObjectKeyError("Empty path segment in object key");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(decoded)) throw new InvalidObjectKeyError("Control character in object key");
  const segments = decoded.split("/");
  if (segments.some((s) => s === "." || s === "..")) {
    throw new InvalidObjectKeyError("Path traversal in object key");
  }
  if (!decoded.startsWith(VENDOR_KEY_PREFIX)) {
    throw new InvalidObjectKeyError("Object key is outside the vendor namespace");
  }
  if (decoded.length > 1024) throw new InvalidObjectKeyError("Object key too long");

  return decoded;
}

/** Best-effort variant used by the reference scanner: never throws. */
export function objectKeyFromStoredValue(raw: unknown): string | null {
  try {
    return normalizeObjectKey(raw);
  } catch {
    return null;
  }
}

/**
 * The vendor id segment of a canonical key: "vendors/<id>/…" → "<id>".
 * Returns null for a non-canonical key.
 */
export function vendorIdFromKey(key: string): string | null {
  if (!key.startsWith(VENDOR_KEY_PREFIX)) return null;
  const rest = key.slice(VENDOR_KEY_PREFIX.length);
  const id = rest.split("/")[0];
  return id || null;
}

/** True only when the key lives under this vendor's own prefix. */
export function keyBelongsToVendor(key: string, vendorId: string): boolean {
  if (!key || !vendorId) return false;
  const owner = vendorIdFromKey(key);
  return owner !== null && owner === vendorId;
}

/**
 * StorageFile.r2Url historically holds the bare key, but older rows and other
 * importers stored a full URL. Both must resolve to the same key.
 */
export function storageFileKey(row: { fileKey?: string | null; r2Url?: string | null }): string | null {
  return objectKeyFromStoredValue(row.fileKey) ?? objectKeyFromStoredValue(row.r2Url);
}
