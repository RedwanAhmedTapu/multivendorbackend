-- Image lifecycle management for vendor storage / store editor (2026-12-04).
--
-- ADDITIVE ONLY. Adds object-lifecycle state to "StorageFile" and a durable
-- cleanup queue for R2 deletions that could not be confirmed.
--
-- Why: deleting an uploaded store-editor image used to either do nothing (the
-- editor only cleared local state) or remove the R2 object unconditionally
-- while the database row survived. Neither path knew whether the object was
-- still referenced by another component, so shared images could be destroyed
-- and orphaned objects accumulated.
--
--   object_deleted_at  when the R2 object was confirmed gone
--   deletion_status    ACTIVE | PENDING | DEFERRED | DELETED
--   claimed_at         set when a component config first references the
--                      upload; only claimed objects are deletable through the
--                      store editor (guessing a key is not enough)
--
-- Existing rows keep their current meaning: isActive = true -> ACTIVE,
-- isActive = false (already soft-deleted) -> PENDING, i.e. eligible for the
-- cleanup sweep to confirm and remove the object. No object is deleted by
-- this migration.
--
-- Rollback: drop the four columns + the table and the enum below.

DO $$ BEGIN
  CREATE TYPE "StorageDeletionStatus" AS ENUM ('ACTIVE', 'PENDING', 'DEFERRED', 'DELETED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "StorageFile"
  ADD COLUMN IF NOT EXISTS "object_deleted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deletion_status"   "StorageDeletionStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS "claimed_at"        TIMESTAMP(3);

UPDATE "StorageFile"
   SET "deletion_status" = 'PENDING'
 WHERE "isActive" = false
   AND "deletion_status" = 'ACTIVE';

CREATE INDEX IF NOT EXISTS "StorageFile_vendorId_fileKey_idx"
  ON "StorageFile" ("vendorId", "fileKey");

CREATE INDEX IF NOT EXISTS "StorageFile_deletion_status_deletedAt_idx"
  ON "StorageFile" ("deletion_status", "deletedAt");

CREATE TABLE IF NOT EXISTS "storage_cleanup_jobs" (
  "id"              TEXT        NOT NULL,
  "fileKey"         TEXT        NOT NULL,
  "storage_file_id" TEXT,
  "vendor_id"       TEXT,
  "reason"          TEXT        NOT NULL,
  "attempts"        INTEGER     NOT NULL DEFAULT 0,
  "last_error"      TEXT,
  "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at"     TIMESTAMP(3),
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL,
  CONSTRAINT "storage_cleanup_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "storage_cleanup_jobs_fileKey_key"
  ON "storage_cleanup_jobs" ("fileKey");

CREATE INDEX IF NOT EXISTS "storage_cleanup_jobs_resolved_at_next_attempt_at_idx"
  ON "storage_cleanup_jobs" ("resolved_at", "next_attempt_at");
