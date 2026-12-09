// src/modules/try-on/photos.service.ts
//
// Shopper try-on photos. Hard rules (design §1.8 / user decision 5):
//   - explicit consent recorded on every upload (consentVersion + consentAt)
//   - EXIF/GPS stripped by sharp (metadata is dropped unless .withMetadata()
//     is called — we never call it), auto-orientation applied, resized ≤2048px,
//     re-encoded to webp
//   - stored PRIVATE in R2 under try-on/photos/, readable only via presigned GET
//   - auto-deleted after settings.photoRetentionHours (photo-sweep job)

import { randomUUID } from "node:crypto";
import sharp from "sharp";
import type { TryOnSettingsService } from "./settings.service.ts";
import { deleteTryOnObject, presignTryOnGet, putTryOnObject, tryOnPhotoKey } from "./storage.ts";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5MB, matches design
const MAX_DIMENSION = 2048;

export interface PhotoRow {
  id: string;
  userId: string;
  r2Key: string;
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
  consentVersion: string;
  consentAt: Date;
  expiresAt: Date;
  deletedAt: Date | null;
}

interface PhotoDb {
  userTryOnPhoto: {
    create(args: { data: Record<string, unknown> }): Promise<PhotoRow>;
    findUnique(args: { where: { id: string } }): Promise<PhotoRow | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<PhotoRow | null>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<PhotoRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    findMany(args: { where: Record<string, unknown>; take?: number }): Promise<PhotoRow[]>;
  };
}

export interface PhotoStorage {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  del(key: string): Promise<void>;
  presign(key: string, expiresInSec?: number): Promise<string>;
}

const r2Storage: PhotoStorage = {
  put: (k, b, c) => putTryOnObject(k, b, c),
  del: (k) => deleteTryOnObject(k),
  presign: (k, s) => presignTryOnGet(k, s),
};

export function createTryOnPhotosService(
  db: PhotoDb,
  settings: Pick<TryOnSettingsService, "getDefaults">,
  storage: PhotoStorage = r2Storage,
  opts: { now?: () => Date; processImage?: (buf: Buffer) => Promise<{ data: Buffer; width: number; height: number }> } = {}
) {
  const now = opts.now ?? (() => new Date());

  async function processImage(buf: Buffer) {
    if (opts.processImage) return opts.processImage(buf);
    const out = await sharp(buf)
      .rotate() // honour EXIF orientation, then drop all metadata (default)
      .resize(MAX_DIMENSION, MAX_DIMENSION, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    return { data: out.data, width: out.info.width, height: out.info.height };
  }

  /** Upload + store. Throws coded errors the route maps to HTTP. */
  async function upload(args: {
    userId: string;
    file: { buffer: Buffer; mimetype: string; size: number; originalname?: string };
    consent: boolean;
    consentVersion?: string;
  }): Promise<PhotoRow> {
    if (!args.consent) {
      const err = new Error("consent required") as Error & { code?: string };
      err.code = "CONSENT_REQUIRED";
      throw err;
    }
    if (!args.file?.buffer?.length) {
      const err = new Error("photo file required") as Error & { code?: string };
      err.code = "PHOTO_REQUIRED";
      throw err;
    }
    if (args.file.size > MAX_PHOTO_BYTES || args.file.buffer.length > MAX_PHOTO_BYTES) {
      const err = new Error("photo too large") as Error & { code?: string };
      err.code = "PHOTO_TOO_LARGE";
      throw err;
    }
    if (!/^image\//.test(args.file.mimetype)) {
      const err = new Error("only image uploads allowed") as Error & { code?: string };
      err.code = "BAD_FILE_TYPE";
      throw err;
    }

    const defaults = await settings.getDefaults();
    const { data, width, height } = await processImage(args.file.buffer);
    const id = randomUUID();
    const r2Key = tryOnPhotoKey(args.userId, id);
    await storage.put(r2Key, data, "image/webp");

    const at = now();
    return db.userTryOnPhoto.create({
      data: {
        id,
        userId: args.userId,
        r2Key,
        mimeType: "image/webp",
        bytes: data.length,
        width,
        height,
        consentVersion: args.consentVersion || defaults.consentVersion,
        consentAt: at,
        expiresAt: new Date(at.getTime() + defaults.photoRetentionHours * 3_600_000),
      },
    });
  }

  async function getForUser(id: string, userId: string): Promise<PhotoRow | null> {
    return db.userTryOnPhoto.findFirst({ where: { id, userId } });
  }

  async function remove(id: string, userId: string): Promise<{ ok: boolean; already?: boolean }> {
    const row = await db.userTryOnPhoto.findFirst({ where: { id, userId } });
    if (!row) return { ok: false };
    if (row.deletedAt) return { ok: true, already: true };
    await db.userTryOnPhoto.update({ where: { id }, data: { deletedAt: now() } });
    try {
      await storage.del(row.r2Key);
    } catch (err) {
      console.warn("[try-on] photo R2 delete failed (sweep will retry):", (err as Error).message);
    }
    return { ok: true };
  }

  /** Presigned GET for the owner only — never a raw/public URL. */
  async function viewUrl(row: PhotoRow): Promise<string | null> {
    if (row.deletedAt || row.expiresAt <= now()) return null;
    return storage.presign(row.r2Key, 900);
  }

  /** True when the photo can back a new reservation. */
  function usable(row: PhotoRow | null): row is PhotoRow {
    return !!row && !row.deletedAt && row.expiresAt > now();
  }

  /** Sweep: delete R2 objects + mark rows for photos past expiresAt. Returns count. */
  async function sweepExpired(limit = 100): Promise<number> {
    const rows = await db.userTryOnPhoto.findMany({
      where: { expiresAt: { lte: now() }, deletedAt: null },
      take: limit,
    });
    let n = 0;
    for (const row of rows) {
      const upd = await db.userTryOnPhoto.updateMany({
        where: { id: row.id, deletedAt: null },
        data: { deletedAt: now() },
      });
      if (upd.count !== 1) continue;
      try {
        await storage.del(row.r2Key);
      } catch (err) {
        console.warn("[try-on] sweep photo delete failed:", (err as Error).message);
      }
      n += 1;
    }
    return n;
  }

  return { upload, getForUser, remove, viewUrl, usable, sweepExpired, processImage };
}

export type TryOnPhotosService = ReturnType<typeof createTryOnPhotosService>;
