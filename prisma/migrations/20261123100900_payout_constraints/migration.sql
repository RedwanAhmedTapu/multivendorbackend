-- Payout Step 2 / Migration C — constraints, immutability and backfills
-- (2026-11-23).
--
-- Hand-written SQL (Prisma cannot express partial indexes, CHECKs or
-- triggers). Everything here is additive: no column is dropped, no row is
-- deleted, and the only UPDATEs are the clearly-labelled backfills at the end.
--
-- PREFLIGHT (run before deploying this migration to any database that has
-- payout rows; a duplicate result means the one-open-item index will fail):
--
--   SELECT "vendorId", count(*) AS open_items
--   FROM "payout_batch_items"
--   WHERE "status" IN ('PENDING','APPROVED','HELD')
--   GROUP BY "vendorId" HAVING count(*) > 1;
--
-- TEST CLEANUP (A6): the append-only and TRUNCATE triggers below deliberately
-- forbid UPDATE/DELETE/TRUNCATE on payout_audit_logs, payout_transactions,
-- payout_reversals and payout_item_proofs. Test suites clean up by dropping
-- and recreating the disposable database (or schema), never by TRUNCATE.

-- ─────────────────────────────────────────────────────────────────────────
-- 1. Partial unique indexes
-- ─────────────────────────────────────────────────────────────────────────

-- One open item per vendor. A vendor may reappear in a later batch only after
-- the previous item is PAID, CANCELLED, FAILED or REVERSED.
CREATE UNIQUE INDEX IF NOT EXISTS "payout_items_one_open_per_vendor"
  ON "payout_batch_items"("vendorId")
  WHERE "status" IN ('PENDING','APPROVED','HELD');

-- Exactly one payout default per vendor (across instrument types).
CREATE UNIQUE INDEX IF NOT EXISTS "vendor_payment_accounts_one_payout_default"
  ON "vendor_payment_accounts"("vendorId")
  WHERE "isPayoutDefault" = true;

-- At most one ACTIVE hold per item.
CREATE UNIQUE INDEX IF NOT EXISTS "payout_holds_one_active_per_item"
  ON "payout_holds"("itemId")
  WHERE "status" = 'ACTIVE' AND "itemId" IS NOT NULL;

-- At most one CONFIRMED transfer per item (a reversal is a separate event).
CREATE UNIQUE INDEX IF NOT EXISTS "payout_transactions_one_confirmed_per_item"
  ON "payout_transactions"("itemId")
  WHERE "event" = 'CONFIRMED';

-- The same proof file cannot be attached twice to one item.
CREATE UNIQUE INDEX IF NOT EXISTS "payout_item_proofs_unique_hash"
  ON "payout_item_proofs"("itemId", "fileHash")
  WHERE "fileHash" IS NOT NULL;

-- Auto-proposal idempotency: one system-created batch per (cycle, periodKey).
CREATE UNIQUE INDEX IF NOT EXISTS "payout_batches_system_cycle_period_key"
  ON "payout_batches"("cycle", "periodKey")
  WHERE "systemCreated" = true;

-- At most one system actor.
CREATE UNIQUE INDEX IF NOT EXISTS "users_one_system_actor"
  ON "users"("isSystemActor")
  WHERE "isSystemActor" = true;

-- ─────────────────────────────────────────────────────────────────────────
-- 2. CHECK constraints
-- ─────────────────────────────────────────────────────────────────────────

DO $$ BEGIN
  ALTER TABLE "payout_transactions"
    ADD CONSTRAINT "payout_transactions_amount_positive" CHECK ("amount" > 0),
    ADD CONSTRAINT "payout_transactions_failed_reason"
      CHECK ("event" <> 'FAILED' OR "failureReason" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "payout_reversals"
    ADD CONSTRAINT "payout_reversals_amount_positive" CHECK ("amount" > 0),
    ADD CONSTRAINT "payout_reversals_reason_present" CHECK (length(btrim("reason")) >= 5);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "payout_item_proofs"
    ADD CONSTRAINT "payout_item_proofs_shape" CHECK (
      ("type" <> 'TRX_ID' OR "trxId" IS NOT NULL)
      AND ("type" = 'TRX_ID' OR "fileKey" IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "vendor_payment_accounts"
    ADD CONSTRAINT "vendor_payment_accounts_verified_coherent" CHECK (
      "payoutStatus" <> 'VERIFIED'
      OR ("verifiedAt" IS NOT NULL AND "verificationSource" IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Evaluated for new rows only: legacy batches are never rewritten.
DO $$ BEGIN
  ALTER TABLE "payout_batches"
    ADD CONSTRAINT "payout_batches_approver_differs" CHECK (
      "approvedById" IS NULL OR "createdById" IS NULL OR "approvedById" <> "createdById"
    ) NOT VALID,
    ADD CONSTRAINT "payout_batches_system_cycle_period" CHECK (
      NOT "systemCreated" OR ("cycle" IS NOT NULL AND "periodKey" IS NOT NULL)
    ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─────────────────────────────────────────────────────────────────────────
-- 3. Append-only enforcement
-- ─────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION payout_forbid_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (attempted %)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation';
END $$;

DROP TRIGGER IF EXISTS payout_audit_logs_append_only ON "payout_audit_logs";
CREATE TRIGGER payout_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON "payout_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION payout_forbid_write();
DROP TRIGGER IF EXISTS payout_audit_logs_no_truncate ON "payout_audit_logs";
CREATE TRIGGER payout_audit_logs_no_truncate
  BEFORE TRUNCATE ON "payout_audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION payout_forbid_write();

DROP TRIGGER IF EXISTS payout_transactions_append_only ON "payout_transactions";
CREATE TRIGGER payout_transactions_append_only
  BEFORE UPDATE OR DELETE ON "payout_transactions"
  FOR EACH ROW EXECUTE FUNCTION payout_forbid_write();
DROP TRIGGER IF EXISTS payout_transactions_no_truncate ON "payout_transactions";
CREATE TRIGGER payout_transactions_no_truncate
  BEFORE TRUNCATE ON "payout_transactions"
  FOR EACH STATEMENT EXECUTE FUNCTION payout_forbid_write();

DROP TRIGGER IF EXISTS payout_reversals_append_only ON "payout_reversals";
CREATE TRIGGER payout_reversals_append_only
  BEFORE UPDATE OR DELETE ON "payout_reversals"
  FOR EACH ROW EXECUTE FUNCTION payout_forbid_write();
DROP TRIGGER IF EXISTS payout_reversals_no_truncate ON "payout_reversals";
CREATE TRIGGER payout_reversals_no_truncate
  BEFORE TRUNCATE ON "payout_reversals"
  FOR EACH STATEMENT EXECUTE FUNCTION payout_forbid_write();

DROP TRIGGER IF EXISTS payout_item_proofs_append_only ON "payout_item_proofs";
CREATE TRIGGER payout_item_proofs_append_only
  BEFORE UPDATE OR DELETE ON "payout_item_proofs"
  FOR EACH ROW EXECUTE FUNCTION payout_forbid_write();
DROP TRIGGER IF EXISTS payout_item_proofs_no_truncate ON "payout_item_proofs";
CREATE TRIGGER payout_item_proofs_no_truncate
  BEFORE TRUNCATE ON "payout_item_proofs"
  FOR EACH STATEMENT EXECUTE FUNCTION payout_forbid_write();

-- ─────────────────────────────────────────────────────────────────────────
-- 4. Immutability of verified accounts and approved snapshots
-- ─────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION vendor_payment_accounts_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."payoutStatus" = 'VERIFIED' AND (
       NEW."accountNumber"  IS DISTINCT FROM OLD."accountNumber"
    OR NEW."walletNumber"   IS DISTINCT FROM OLD."walletNumber"
    OR NEW."mobileProvider" IS DISTINCT FROM OLD."mobileProvider"
    OR NEW."bankBranchId"   IS DISTINCT FROM OLD."bankBranchId"
    OR NEW."cardProcessor"  IS DISTINCT FROM OLD."cardProcessor"
    OR NEW."merchantId"     IS DISTINCT FROM OLD."merchantId"
  ) THEN
    RAISE EXCEPTION 'A verified payout account cannot be edited in place; add a new account and verify it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS vendor_payment_accounts_identity_immutable ON "vendor_payment_accounts";
CREATE TRIGGER vendor_payment_accounts_identity_immutable
  BEFORE UPDATE ON "vendor_payment_accounts"
  FOR EACH ROW EXECUTE FUNCTION vendor_payment_accounts_identity_immutable();

CREATE OR REPLACE FUNCTION payout_item_snapshot_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "payout_batches" b
    WHERE b."id" = NEW."batchId"
      AND b."status" IN ('APPROVED','PARTIALLY_PAID','PAID','EXPORTED')
  ) AND (
       NEW."paymentAccountId"           IS DISTINCT FROM OLD."paymentAccountId"
    OR NEW."paymentMethod"              IS DISTINCT FROM OLD."paymentMethod"
    OR NEW."paymentProviderName"        IS DISTINCT FROM OLD."paymentProviderName"
    OR NEW."accountHolderNameSnapshot"  IS DISTINCT FROM OLD."accountHolderNameSnapshot"
    OR NEW."maskedNumberSnapshot"       IS DISTINCT FROM OLD."maskedNumberSnapshot"
    OR NEW."accountSnapshotHash"        IS DISTINCT FROM OLD."accountSnapshotHash"
  ) THEN
    RAISE EXCEPTION 'The account snapshot cannot change after the batch is approved'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS payout_item_snapshot_immutable ON "payout_batch_items";
CREATE TRIGGER payout_item_snapshot_immutable
  BEFORE UPDATE ON "payout_batch_items"
  FOR EACH ROW EXECUTE FUNCTION payout_item_snapshot_immutable();

-- ─────────────────────────────────────────────────────────────────────────
-- 5. Backfills (idempotent; no invented actors, no rewriting of money)
-- ─────────────────────────────────────────────────────────────────────────

-- 5.1 Legacy HELD items become one ACTIVE hold each. heldBy stays NULL and
-- heldAt is the last known write, labelled BACKFILL.
INSERT INTO "payout_holds"
  ("id", "vendorId", "batchId", "itemId", "reason", "heldBy", "heldAt", "status", "source")
SELECT gen_random_uuid()::text,
       i."vendorId",
       i."batchId",
       i."id",
       COALESCE(NULLIF(btrim(i."heldReason"), ''), 'Unspecified (backfilled from item state)'),
       NULL,
       i."updatedAt",
       'ACTIVE',
       'BACKFILL'
FROM "payout_batch_items" i
WHERE i."status" = 'HELD'
  AND NOT EXISTS (
    SELECT 1 FROM "payout_holds" h
    WHERE h."itemId" = i."id" AND h."status" = 'ACTIVE'
  );

-- 5.2 Historical PAID items are imported as RECORDED_ONLY transfers. They are
-- never presented as statement- or provider-verified.
INSERT INTO "payout_transactions"
  ("id", "attemptId", "itemId", "batchId", "vendorId", "amount", "method",
   "reference", "event", "source", "verificationLevel", "actorUserId", "createdAt")
SELECT gen_random_uuid()::text,
       'PAYOUT_TX:' || i."id",
       i."id",
       i."batchId",
       i."vendorId",
       i."amount",
       COALESCE(i."method", 'UNKNOWN'),
       i."reference",
       'CONFIRMED',
       'BACKFILL',
       'RECORDED_ONLY',
       i."paidById",
       COALESCE(i."paidAt", i."updatedAt")
FROM "payout_batch_items" i
WHERE i."status" = 'PAID'
  AND NOT EXISTS (
    SELECT 1 FROM "payout_transactions" t
    WHERE t."itemId" = i."id" AND t."event" = 'CONFIRMED'
  );

-- 5.3 Cutover grandfathering (A5): existing active accounts become VERIFIED
-- with source GRANDFATHERED and a 60-day verification window. After that
-- instant they are not selectable until an administrator verifies them.
-- New accounts created after this migration start PENDING_VERIFICATION and
-- are not touched by this statement.
UPDATE "vendor_payment_accounts"
SET "payoutStatus"           = 'VERIFIED',
    "verifiedAt"             = COALESCE("updatedAt", "createdAt"),
    "verifiedBy"             = NULL,
    "verificationSource"     = 'GRANDFATHERED',
    "verificationNote"       = 'Grandfathered at payout cutover; not re-verified by an administrator',
    "grandfatheredUntil"     = CURRENT_TIMESTAMP + INTERVAL '60 days'
WHERE "payoutStatus" = 'PENDING_VERIFICATION'
  AND "isActive" = true;

-- 5.4 A3: set the payout default only when the vendor has EXACTLY ONE active
-- VERIFIED account. Vendors with zero or several choose explicitly; there is
-- no read-time "method chosen for the batch" fallback.
WITH eligible AS (
  SELECT "vendorId"
  FROM "vendor_payment_accounts"
  WHERE "isActive" = true AND "payoutStatus" = 'VERIFIED'
  GROUP BY "vendorId"
  HAVING count(*) = 1
)
UPDATE "vendor_payment_accounts" a
SET "isPayoutDefault" = true
FROM eligible e
WHERE a."vendorId" = e."vendorId"
  AND a."isActive" = true
  AND a."payoutStatus" = 'VERIFIED'
  AND NOT EXISTS (
    SELECT 1 FROM "vendor_payment_accounts" d
    WHERE d."vendorId" = e."vendorId" AND d."isPayoutDefault" = true
  );

-- Intentionally NOT backfilled: VendorPayable.totalPayable / totalSales /
-- totalOrders history. Counters already inflated by generic reversals stay
-- as-is; a read-only reconciliation report is delivered instead of a silent
-- rewrite. See the accounting-hardening task.
