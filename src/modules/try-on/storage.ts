// src/modules/try-on/storage.ts
//
// Private R2 storage for try-on objects. Keys live under "try-on/" and are
// NEVER public — every read goes through a 15-minute presigned GET. Objects
// are deleted by the photo/result sweep jobs (24h retention).

import { PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getR2Client } from "../../lib/r2-client.ts";

const BUCKET = () => process.env.R2_BUCKET_NAME!;
export const TRY_ON_KEY_PREFIX = "try-on/";

export function tryOnPhotoKey(userId: string, photoId: string): string {
  return `${TRY_ON_KEY_PREFIX}photos/${userId}/${photoId}.webp`;
}

export function tryOnAssetKey(productId: string, assetId: string): string {
  return `${TRY_ON_KEY_PREFIX}assets/${productId}/${assetId}.webp`;
}

export function tryOnResultKey(reservationId: string): string {
  return `${TRY_ON_KEY_PREFIX}results/${reservationId}/result.webp`;
}

export function tryOnResultThumbKey(reservationId: string): string {
  return `${TRY_ON_KEY_PREFIX}results/${reservationId}/thumb.webp`;
}

export async function putTryOnObject(key: string, body: Buffer, contentType = "image/webp"): Promise<void> {
  await getR2Client().send(
    new PutObjectCommand({
      Bucket: BUCKET(),
      Key: key,
      Body: body,
      ContentType: contentType,
      Metadata: { uploadedAt: new Date().toISOString() },
    })
  );
}

export async function deleteTryOnObject(key: string): Promise<void> {
  await getR2Client().send(new DeleteObjectCommand({ Bucket: BUCKET(), Key: key }));
}

/** Presigned GET — default 15 minutes, per design §4. */
export async function presignTryOnGet(key: string, expiresInSec = 900): Promise<string> {
  return getSignedUrl(getR2Client(), new GetObjectCommand({ Bucket: BUCKET(), Key: key }), { expiresIn: expiresInSec });
}
