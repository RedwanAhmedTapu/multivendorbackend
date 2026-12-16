-- Ad payment settlement fields on topup + purchase intents (gateway tranId,
-- provider, verification evidence). Additive only.
ALTER TABLE "ad_topup_payments"
    ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'BDT',
    ADD COLUMN "tranId" TEXT,
    ADD COLUMN "paymentProviderId" TEXT,
    ADD COLUMN "gatewayRef" TEXT,
    ADD COLUMN "verification" JSONB,
    ADD COLUMN "failureReason" TEXT,
    ADD COLUMN "verifiedAt" TIMESTAMP(3),
    ADD COLUMN "appliedAt" TIMESTAMP(3),
    ADD COLUMN "initiatedByUserId" TEXT;
CREATE UNIQUE INDEX "ad_topup_payments_tranId_key" ON "ad_topup_payments"("tranId");

ALTER TABLE "ad_purchase_payments"
    ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'BDT',
    ADD COLUMN "tranId" TEXT,
    ADD COLUMN "paymentProviderId" TEXT,
    ADD COLUMN "gatewayRef" TEXT,
    ADD COLUMN "verification" JSONB,
    ADD COLUMN "failureReason" TEXT,
    ADD COLUMN "verifiedAt" TIMESTAMP(3),
    ADD COLUMN "appliedAt" TIMESTAMP(3),
    ADD COLUMN "initiatedByUserId" TEXT;
CREATE UNIQUE INDEX "ad_purchase_payments_tranId_key" ON "ad_purchase_payments"("tranId");
