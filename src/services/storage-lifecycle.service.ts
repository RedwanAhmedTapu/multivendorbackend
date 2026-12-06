// src/services/storage-lifecycle.service.ts
//
// Object lifecycle for vendor-uploaded images: claim → release → delete.
//
// THE PROBLEM
// -----------
// A vendor-uploaded image is one R2 object plus one StorageFile row, but the
// *references* to it are plain URL strings copied into decoration config JSON.
// The editor's remove button only cleared local React state, so:
//   • R2 kept the object forever (orphans), and
//   • the "delete file" endpoint that did exist removed the object
//     unconditionally, with no idea whether another component (or another
//     vendor) still pointed at it.
//
// THE CONTRACT (what this service guarantees)
// -------------------------------------------
// 1. Ownership is decided server-side from the StorageFile row (vendorId) and,
//    when a component is named, from that component's decoration → vendorId.
//    A key that no StorageFile row owns is NOT deletable — uploading an object
//    does not by itself give anyone the right to delete it.
// 2. The object is deleted only when `findReferences` returns zero live
//    references. Shared images therefore survive by construction.
// 3. The database state changes first (the reference is already gone — the
//    editor persisted that before calling), then R2 is attempted. If R2 fails,
//    the row is DEFERRED + a StorageCleanupJob row is written, and the caller
//    is told the deletion did NOT complete. We never report success for an
//    object that is still in the bucket.
// 4. Every step is idempotent: deleting an already-deleted object returns
//    "already_deleted"; a repeated request after a partial failure resumes
//    where the previous one stopped.

import { PrismaClient, Prisma, StorageDeletionStatus } from "@prisma/client";
import { deleteFromR2 } from "../lib/cloudflare-r2.ts";
import { findReferences, StorageReferenceScanError, type ReferenceHit } from "../lib/storage-reference-tracker.ts";
import {
  InvalidObjectKeyError,
  keyBelongsToVendor,
  normalizeObjectKey,
  storageFileKey,
} from "../lib/storage-file-key.ts";

const prisma = new PrismaClient();

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export type DeleteOutcome =
  /** Object confirmed gone from R2. */
  | "deleted"
  /** Nothing pointed at the object; R2 was not touched (already gone). */
  | "already_deleted"
  /** Still referenced elsewhere — object intentionally kept. */
  | "retained"
  /** R2 refused / errored. A cleanup job will retry; object still exists. */
  | "deferred"
  /** Ownership or key validation failed — nothing was touched. */
  | "rejected";

export interface DeleteImageResult {
  outcome: DeleteOutcome;
  key: string | null;
  /** Human-readable reason for rejected / retained / deferred. */
  message?: string;
  /** Live references that blocked deletion (retained only). */
  references?: ReferenceHit[];
  /** True when the R2 object is known to be gone. */
  objectDeleted: boolean;
  /** True when the vendor may safely drop the URL from their config. */
  safeToRemoveReference: boolean;
  cleanupJobId?: string;
}

export class StorageLifecycleError extends Error {
  // Strip-only safe: explicit fields instead of constructor parameter properties
  // (Node's native TypeScript loader rejects `constructor(public readonly x)`).
  public readonly status: number;
  public readonly code: string;
  constructor(
    message: string,
    status: number,
    code: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "StorageLifecycleError";
  }
}

type Db = PrismaClient | Prisma.TransactionClient;

export interface StorageLifecycleDeps {
  db: Db;
  /** Injectable for tests / real-R2 verification. */
  deleteObject: (key: string) => Promise<void>;
  now: () => Date;
}

export function defaultDeps(): StorageLifecycleDeps {
  return { db: prisma, deleteObject: deleteFromR2, now: () => new Date() };
}

// ─────────────────────────────────────────────────────────────────────────
// Ownership
// ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve the canonical key of an object this vendor actually uploaded.
 * Throws 400/403 when the value is not a key, or the key belongs to someone
 * else. Never trusts the client's claim beyond using it as a lookup input.
 */
export async function resolveOwnedObjectKey(
  deps: StorageLifecycleDeps,
  vendorId: string,
  rawReference: unknown,
): Promise<{ key: string; file: { id: string; fileKey: string; fileSize: bigint; fileType: string; deletionStatus: StorageDeletionStatus; objectDeletedAt: Date | null; isActive: boolean } }> {
  let key: string | null;
  try {
    key = normalizeObjectKey(rawReference);
  } catch (err) {
    const msg = err instanceof InvalidObjectKeyError ? err.message : "Invalid image reference";
    throw new StorageLifecycleError(msg, 400, "INVALID_REFERENCE");
  }
  if (!key) throw new StorageLifecycleError("Missing image reference", 400, "INVALID_REFERENCE");

  // The key namespace itself must be this vendor's.
  if (!keyBelongsToVendor(key, vendorId)) {
    throw new StorageLifecycleError("This image belongs to another vendor", 403, "NOT_OWNER");
  }

  const file = await deps.db.storageFile.findFirst({
    where: { fileKey: key, vendorId },
    select: {
      id: true,
      fileKey: true,
      fileSize: true,
      fileType: true,
      deletionStatus: true,
      objectDeletedAt: true,
      isActive: true,
    },
  });
  if (!file) {
    // Either never uploaded through the vendor-storage route, or not this
    // vendor's. Same answer either way — no information leak.
    throw new StorageLifecycleError("Image not found for this vendor", 404, "NOT_FOUND");
  }

  return { key, file };
}

/**
 * When the request names a component, verify the component belongs to a
 * decoration owned by this vendor. Prevents using a victim's component id to
 * delete the victim's image.
 */
export async function assertComponentOwnership(
  db: Db,
  vendorId: string,
  decorationId: string,
  componentId: string,
): Promise<void> {
  const component = await db.decorationComponent.findFirst({
    where: { id: componentId, decorationId, decoration: { vendorId } },
    select: { id: true },
  });
  if (!component) {
    throw new StorageLifecycleError("Component not found for this vendor", 404, "COMPONENT_NOT_FOUND");
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Claim — bind an upload to a component
// ─────────────────────────────────────────────────────────────────────────

/**
 * Mark an uploaded object as used by a component config. Called by the editor
 * right after it persists a new image URL into the config. Only claimed
 * objects can be deleted, so a key that was merely uploaded (or guessed) is
 * never removable.
 *
 * Idempotent: claiming twice is a no-op.
 */
export async function claimImage(
  deps: StorageLifecycleDeps,
  vendorId: string,
  rawReference: unknown,
): Promise<{ key: string; fileId: string; alreadyClaimed: boolean }> {
  const { key, file } = await resolveOwnedObjectKey(deps, vendorId, rawReference);
  if (file.deletionStatus === StorageDeletionStatus.DELETED) {
    throw new StorageLifecycleError("This image has already been deleted", 409, "ALREADY_DELETED");
  }
  if (file.deletionStatus === StorageDeletionStatus.PENDING || file.deletionStatus === StorageDeletionStatus.DEFERRED) {
    // Re-claiming an object that was queued for deletion cancels the cleanup:
    // the vendor is using it again (e.g. they removed it, then pressed undo).
    await deps.db.storageFile.update({
      where: { id: file.id },
      data: { deletionStatus: StorageDeletionStatus.ACTIVE, isActive: true, deletedAt: null },
    });
    await deps.db.storageCleanupJob.updateMany({
      where: { fileKey: key, resolvedAt: null },
      data: { resolvedAt: deps.now(), reason: "reclaimed" },
    });
    return { key, fileId: file.id, alreadyClaimed: false };
  }
  if (file.deletionStatus === StorageDeletionStatus.ACTIVE) {
    return { key, fileId: file.id, alreadyClaimed: true };
  }
  return { key, fileId: file.id, alreadyClaimed: true };
}

// ─────────────────────────────────────────────────────────────────────────
// Release — the delete path
// ─────────────────────────────────────────────────────────────────────────

/**
 * Delete an uploaded image if (and only if) nothing else references it.
 *
 * Call order matters: the editor removes the URL from the component config and
 * PERSISTS that removal first, then calls this. `componentId` is passed so a
 * stale read of the very config being edited cannot block its own deletion.
 */
export async function deleteImage(
  deps: StorageLifecycleDeps,
  vendorId: string,
  rawReference: unknown,
  opts: { componentId?: string | null; source?: string } = {},
): Promise<DeleteImageResult> {
  const { key, file } = await resolveOwnedObjectKey(deps, vendorId, rawReference);

  // ── 1. Idempotent: object already gone ────────────────────────────────
  if (file.deletionStatus === StorageDeletionStatus.DELETED || file.objectDeletedAt) {
    return {
      outcome: "already_deleted",
      key,
      objectDeleted: true,
      safeToRemoveReference: true,
      message: "Image was already deleted",
    };
  }

  // ── 2. Reference check (fails closed) ─────────────────────────────────
  let report;
  try {
    report = await findReferences(deps.db, key, { excludeComponentId: opts.componentId ?? null });
  } catch (err) {
    const reason =
      err instanceof StorageReferenceScanError
        ? "Could not verify whether this image is still in use — nothing was deleted. Try again shortly."
        : "Reference check failed — nothing was deleted.";
    await queueCleanup(deps, { key, fileId: file.id, vendorId, reason: "reference-scan-failed", error: String((err as Error)?.message ?? err) });
    return {
      outcome: "deferred",
      key,
      objectDeleted: false,
      safeToRemoveReference: true, // the vendor already removed the reference locally
      message: reason,
    };
  }

  if (!report.deletable) {
    // Someone else still points at this object. Keep it, and make sure the row
    // stays ACTIVE so quota accounting and later requests see a live object.
    await deps.db.storageFile.update({
      where: { id: file.id },
      data: { deletionStatus: StorageDeletionStatus.ACTIVE, isActive: true },
    });
    return {
      outcome: "retained",
      key,
      references: report.references,
      objectDeleted: false,
      safeToRemoveReference: true,
      message:
        report.references.length === 1
          ? "Image is still used elsewhere and was kept"
          : `Image is still used in ${report.references.length} places and was kept`,
    };
  }

  // ── 3. Mark PENDING before touching R2 ────────────────────────────────
  // If the process dies between here and the R2 call, the row is PENDING and
  // the cleanup sweep will finish the job. Never the other way round.
  await deps.db.storageFile.update({
    where: { id: file.id },
    data: { deletionStatus: StorageDeletionStatus.PENDING, deletedAt: deps.now() },
  });

  // ── 4. Delete the object ──────────────────────────────────────────────
  try {
    await deps.deleteObject(key);
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    // DB is authoritative for "we owe a delete"; record it and let the sweep
    // retry. Quota is released only on confirmed deletion (see step 5), so a
    // failed delete cannot silently shrink the vendor's usage.
    const job = await queueCleanup(deps, {
      key,
      fileId: file.id,
      vendorId,
      reason: "r2-delete-failed",
      error: message,
    });
    await deps.db.storageFile.update({
      where: { id: file.id },
      data: { deletionStatus: StorageDeletionStatus.DEFERRED },
    });
    return {
      outcome: "deferred",
      key,
      objectDeleted: false,
      safeToRemoveReference: true,
      cleanupJobId: job.id,
      message: "Image removed from your store, but the file could not be deleted from storage yet. It will be retried automatically.",
    };
  }

  // ── 5. Confirm + reclaim quota ────────────────────────────────────────
  await finalizeDeletion(deps, {
    fileId: file.id,
    key,
    vendorId,
    fileSize: file.fileSize,
    fileType: file.fileType,
  });

  return {
    outcome: "deleted",
    key,
    objectDeleted: true,
    safeToRemoveReference: true,
    message: "Image deleted",
  };
}

/**
 * Post-R2 bookkeeping, shared by the direct path and the cleanup sweep.
 * Idempotent: quota is decremented only on the PENDING/DEFERRED → DELETED
 * transition, so a retry cannot double-count.
 */
async function finalizeDeletion(
  deps: StorageLifecycleDeps,
  args: { fileId: string; key: string; vendorId: string; fileSize: bigint; fileType: string },
) {
  const now = deps.now();
  const claimed = await deps.db.storageFile.updateMany({
    where: {
      id: args.fileId,
      deletionStatus: { in: [StorageDeletionStatus.PENDING, StorageDeletionStatus.DEFERRED, StorageDeletionStatus.ACTIVE] },
    },
    data: {
      deletionStatus: StorageDeletionStatus.DELETED,
      objectDeletedAt: now,
      isActive: false,
      deletedAt: now,
    },
  });

  if (claimed.count > 0) {
    // BigInt guard: never go negative if usage drifted. Built with
    // Prisma.sql fragments so the optional counter can be omitted cleanly.
    const counter =
      args.fileType === "IMAGE"
        ? Prisma.sql`"imageFiles" = GREATEST("imageFiles" - 1, 0),`
        : args.fileType === "DOCUMENT"
        ? Prisma.sql`"documentFiles" = GREATEST("documentFiles" - 1, 0),`
        : Prisma.empty;
    await deps.db.$executeRaw`
      UPDATE vendor_storage_usage
         SET "totalUsedBytes" = GREATEST("totalUsedBytes" - ${args.fileSize}, 0),
             "totalFiles"     = GREATEST("totalFiles" - 1, 0),
             ${counter}
             "lastCalculatedAt" = ${now}
       WHERE "vendorId" = ${args.vendorId}
    `;
  }

  await deps.db.storageCleanupJob.updateMany({
    where: { fileKey: args.key, resolvedAt: null },
    data: { resolvedAt: now, reason: "deleted" },
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Cleanup queue
// ─────────────────────────────────────────────────────────────────────────

/** Upsert an open cleanup job for a key (one open row per key). */
export async function queueCleanup(
  deps: StorageLifecycleDeps,
  args: { key: string; fileId?: string | null; vendorId?: string | null; reason: string; error?: string },
) {
  const existing = await deps.db.storageCleanupJob.findFirst({
    where: { fileKey: args.key, resolvedAt: null },
  });
  if (existing) {
    return deps.db.storageCleanupJob.update({
      where: { id: existing.id },
      data: {
        reason: args.reason,
        lastError: args.error ?? existing.lastError,
        storageFileId: args.fileId ?? existing.storageFileId,
        vendorId: args.vendorId ?? existing.vendorId,
        nextAttemptAt: deps.now(),
      },
    });
  }
  return deps.db.storageCleanupJob.create({
    data: {
      fileKey: args.key,
      storageFileId: args.fileId ?? null,
      vendorId: args.vendorId ?? null,
      reason: args.reason,
      lastError: args.error ?? null,
      nextAttemptAt: deps.now(),
    },
  });
}

/**
 * Retry every due cleanup job. Safe to run concurrently (each key is
 * re-verified: an object that came back into use is skipped and the job is
 * resolved as "reclaimed").
 */
export async function runCleanupSweep(
  deps: StorageLifecycleDeps = defaultDeps(),
  opts: { limit?: number; backoffMs?: number } = {},
): Promise<{ attempted: number; deleted: number; retained: number; failed: number; resolved: number }> {
  const limit = opts.limit ?? 100;
  const backoffMs = opts.backoffMs ?? 15 * 60_000;
  const now = deps.now();

  const jobs = await deps.db.storageCleanupJob.findMany({
    where: { resolvedAt: null, nextAttemptAt: { lte: now } },
    orderBy: { nextAttemptAt: "asc" },
    take: limit,
  });

  let deleted = 0;
  let retained = 0;
  let failed = 0;
  let resolved = 0;

  for (const job of jobs) {
    const file = await deps.db.storageFile.findFirst({ where: { fileKey: job.fileKey } });

    // Row vanished (vendor deleted): nothing to account for, object still goes.
    const vendorId = file?.vendorId ?? job.vendorId ?? null;

    try {
      const report = await findReferences(deps.db, job.fileKey);
      if (!report.deletable) {
        // The object is in use again — keep it, drop the job.
        if (file) {
          await deps.db.storageFile.update({
            where: { id: file.id },
            data: { deletionStatus: StorageDeletionStatus.ACTIVE, isActive: true, deletedAt: null },
          });
        }
        await deps.db.storageCleanupJob.update({
          where: { id: job.id },
          data: { resolvedAt: now, reason: "reclaimed" },
        });
        retained++;
        resolved++;
        continue;
      }

      await deps.deleteObject(job.fileKey);

      if (file && vendorId) {
        await finalizeDeletion(deps, {
          fileId: file.id,
          key: job.fileKey,
          vendorId,
          fileSize: file.fileSize,
          fileType: file.fileType,
        });
      } else {
        await deps.db.storageCleanupJob.update({
          where: { id: job.id },
          data: { resolvedAt: now, reason: "deleted" },
        });
      }
      deleted++;
      resolved++;
    } catch (err) {
      const attempts = job.attempts + 1;
      const delay = Math.min(backoffMs * 2 ** Math.min(attempts, 6), 24 * 3600_000);
      await deps.db.storageCleanupJob.update({
        where: { id: job.id },
        data: {
          attempts,
          lastError: String((err as Error)?.message ?? err).slice(0, 1000),
          nextAttemptAt: new Date(now.getTime() + delay),
        },
      });
      failed++;
    }
  }

  return { attempted: jobs.length, deleted, retained, failed, resolved };
}

/** Exposed for the admin endpoint: open jobs for one vendor. */
export async function listOpenCleanupJobs(db: Db, vendorId?: string) {
  return db.storageCleanupJob.findMany({
    where: { resolvedAt: null, ...(vendorId ? { vendorId } : {}) },
    orderBy: { nextAttemptAt: "asc" },
    take: 200,
  });
}

export const storageLifecycleService = {
  claimImage: (vendorId: string, ref: unknown) => claimImage(defaultDeps(), vendorId, ref),
  deleteImage: (vendorId: string, ref: unknown, opts?: { componentId?: string | null; source?: string }) =>
    deleteImage(defaultDeps(), vendorId, ref, opts),
  runCleanupSweep: (opts?: { limit?: number }) => runCleanupSweep(defaultDeps(), opts),
  listOpenCleanupJobs: (vendorId?: string) => listOpenCleanupJobs(prisma, vendorId),
};

// Re-exported so controllers can build a key without importing the lib twice.
export { normalizeObjectKey, keyBelongsToVendor, storageFileKey };
