-- Vendor Performance Phase 1.5 — document requirements (2026-11-14).
--
-- ADDITIVE ONLY: one NOT NULL column with a default. Existing vendors keep
-- working as non-VAT-registered (VAT_CERTIFICATE is simply not required for
-- them). No backfill, no rewritten rows, no behavior change for existing data.
--
-- vatRegistered drives VENDOR_DOCUMENT_TYPES.VAT_CERTIFICATE.requiredFor in
-- src/constants/vendor-documents.ts.
--
-- Rollback:
--   ALTER TABLE "vendors" DROP COLUMN IF EXISTS "vatRegistered";

ALTER TABLE "vendors"
  ADD COLUMN IF NOT EXISTS "vatRegistered" BOOLEAN NOT NULL DEFAULT false;
