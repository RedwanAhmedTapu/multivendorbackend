-- Payout Step 2 / Migration B6 — transfer proofs (2026-11-23).
--
-- ADDITIVE ONLY (new table + new enum). Proofs are append-only (trigger in
-- Migration C); a wrong upload is superseded, never deleted.
--
-- Storage: fileKey points at private R2 storage. Reads are served through
-- short-lived signed URLs (getSignedR2Url in src/lib/cloudflare-r2.ts); no
-- public URL is ever returned to a client. TRX_ID proofs carry trxId instead
-- of a file.

DO $$ BEGIN
  CREATE TYPE "PayoutProofType" AS ENUM ('RECEIPT_IMAGE', 'RECEIPT_PDF', 'BANK_SLIP', 'TRX_ID');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "payout_item_proofs" (
  "id"         TEXT               NOT NULL,
  "itemId"     TEXT               NOT NULL,
  "type"       "PayoutProofType"  NOT NULL,
  "fileKey"    TEXT,
  "fileHash"   TEXT,
  "mimeType"   TEXT,
  "byteSize"   INTEGER,
  "trxId"      TEXT,
  "note"       TEXT,
  "uploadedBy" TEXT,
  "uploadedAt" TIMESTAMP(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payout_item_proofs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "payout_item_proofs_itemId_uploadedAt_idx"
  ON "payout_item_proofs"("itemId", "uploadedAt");

-- Rollback: DROP TABLE IF EXISTS "payout_item_proofs"; DROP TYPE IF EXISTS "PayoutProofType";
