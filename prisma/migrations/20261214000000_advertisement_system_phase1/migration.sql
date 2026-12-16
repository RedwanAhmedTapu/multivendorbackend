-- Advertisement system phase 1: extend AdCampaign for all ad types + both
-- billing models, add AdPackage / AdPlacementConfig / AdPurchasePayment,
-- relax AdClick/AdDailyStat productId for STORE/BANNER ads (targetKey).
-- Additive only; existing rows (if any) keep working via defaults.

-- ── enums ────────────────────────────────────────────────────────────────
ALTER TYPE "AdCampaignStatus" ADD VALUE IF NOT EXISTS 'PENDING_REVIEW';
ALTER TYPE "AdCampaignStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "AdCampaignStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING';
ALTER TYPE "AdCampaignStatus" ADD VALUE IF NOT EXISTS 'SUSPENDED';

CREATE TYPE "AdType" AS ENUM ('PRODUCT', 'STORE', 'BANNER');
CREATE TYPE "AdBillingModel" AS ENUM ('FIXED_DURATION', 'CPC');
CREATE TYPE "AdDestinationType" AS ENUM ('PRODUCT', 'STORE', 'CAMPAIGN_PAGE', 'EXTERNAL');

-- ── new tables (referenced by ad_campaigns.packageId FK below) ───────────
CREATE TABLE "ad_packages" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "durationDays" INTEGER NOT NULL,
    "price" DECIMAL(18,4) NOT NULL,
    "adTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "placements" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxSlots" INTEGER,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ad_packages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ad_placement_configs" (
    "id" TEXT NOT NULL,
    "placement" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "adTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxSlots" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "allowExternalUrl" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ad_placement_configs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ad_placement_configs_placement_key" ON "ad_placement_configs"("placement");

CREATE TABLE "ad_purchase_payments" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "adCampaignId" TEXT NOT NULL,
    "amount" DECIMAL(18,4) NOT NULL,
    "gateway" TEXT NOT NULL,
    "status" "AdTopupStatus" NOT NULL DEFAULT 'PENDING',
    "transactionId" TEXT,
    "gatewayMeta" JSONB,
    "idempotencyKey" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ad_purchase_payments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ad_purchase_payments_transactionId_key" ON "ad_purchase_payments"("transactionId");
CREATE UNIQUE INDEX "ad_purchase_payments_idempotencyKey_key" ON "ad_purchase_payments"("idempotencyKey");
CREATE INDEX "ad_purchase_payments_vendorId_status_idx" ON "ad_purchase_payments"("vendorId", "status");
CREATE INDEX "ad_purchase_payments_adCampaignId_status_idx" ON "ad_purchase_payments"("adCampaignId", "status");
ALTER TABLE "ad_purchase_payments" ADD CONSTRAINT "ad_purchase_payments_vendorId_fkey"
    FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ad_purchase_payments" ADD CONSTRAINT "ad_purchase_payments_adCampaignId_fkey"
    FOREIGN KEY ("adCampaignId") REFERENCES "ad_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── ad_campaigns extension ───────────────────────────────────────────────
ALTER TABLE "ad_campaigns"
    ADD COLUMN "type" "AdType" NOT NULL DEFAULT 'PRODUCT',
    ADD COLUMN "billingModel" "AdBillingModel" NOT NULL DEFAULT 'CPC',
    ADD COLUMN "placement" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "packageId" TEXT,
    ADD COLUMN "totalBudget" DECIMAL(18,4),
    ADD COLUMN "paidAt" TIMESTAMP(3),
    ADD COLUMN "manualPriority" INTEGER,
    ADD COLUMN "submittedAt" TIMESTAMP(3),
    ADD COLUMN "reviewedById" TEXT,
    ADD COLUMN "reviewedAt" TIMESTAMP(3),
    ADD COLUMN "rejectionReason" TEXT,
    ADD COLUMN "pausedReason" TEXT,
    ADD COLUMN "bannerImage" TEXT,
    ADD COLUMN "bannerImageMobile" TEXT,
    ADD COLUMN "destinationType" "AdDestinationType",
    ADD COLUMN "destinationId" TEXT,
    ADD COLUMN "destinationUrl" TEXT;

ALTER TABLE "ad_campaigns" ALTER COLUMN "dailyBudget" SET DEFAULT 0;
ALTER TABLE "ad_campaigns" ALTER COLUMN "bidCpc" SET DEFAULT 0;

ALTER TABLE "ad_campaigns" ADD CONSTRAINT "ad_campaigns_packageId_fkey"
    FOREIGN KEY ("packageId") REFERENCES "ad_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "ad_campaigns_status_placement_idx" ON "ad_campaigns"("status", "placement");
CREATE INDEX "ad_campaigns_type_status_idx" ON "ad_campaigns"("type", "status");

-- ── ad_clicks / ad_daily_stats: nullable product + targetKey ─────────────
ALTER TABLE "ad_clicks" ALTER COLUMN "productId" DROP NOT NULL;
ALTER TABLE "ad_clicks" ADD COLUMN "targetKey" TEXT NOT NULL DEFAULT '';

ALTER TABLE "ad_daily_stats" ALTER COLUMN "productId" DROP NOT NULL;
ALTER TABLE "ad_daily_stats" ADD COLUMN "targetKey" TEXT NOT NULL DEFAULT '';
DROP INDEX "ad_daily_stats_adCampaignId_productId_date_key";
CREATE UNIQUE INDEX "ad_daily_stats_adCampaignId_targetKey_date_key"
    ON "ad_daily_stats"("adCampaignId", "targetKey", "date");
