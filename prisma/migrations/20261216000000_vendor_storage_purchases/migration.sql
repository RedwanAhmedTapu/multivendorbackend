-- Vendor storage plan purchases (paid quota grants verified by the gateway).
CREATE TABLE "vendor_storage_purchases" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "planKey" TEXT NOT NULL,
    "planName" TEXT NOT NULL,
    "storageGb" INTEGER NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "gateway" TEXT NOT NULL,
    "tranId" TEXT NOT NULL,
    "paymentProviderId" TEXT,
    "gatewayRef" TEXT,
    "verification" JSONB,
    "failureReason" TEXT,
    "initiatedByUserId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_storage_purchases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vendor_storage_purchases_tranId_key" ON "vendor_storage_purchases"("tranId");
CREATE UNIQUE INDEX "vendor_storage_purchases_idempotencyKey_key" ON "vendor_storage_purchases"("idempotencyKey");
CREATE INDEX "vendor_storage_purchases_vendorId_status_idx" ON "vendor_storage_purchases"("vendorId", "status");
CREATE INDEX "vendor_storage_purchases_status_createdAt_idx" ON "vendor_storage_purchases"("status", "createdAt");

ALTER TABLE "vendor_storage_purchases"
    ADD CONSTRAINT "vendor_storage_purchases_vendorId_fkey"
    FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
