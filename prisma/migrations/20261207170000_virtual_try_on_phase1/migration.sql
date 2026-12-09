-- Virtual Try-On Phase 1 (apparel). Additive only — 8 new tables, no existing
-- table altered. Design: docs/audits/VIRTUAL_TRY_ON_DESIGN.md. Rollback: DROP the
-- 8 try_on_* tables in reverse FK order.

-- Virtual Try-On Phase 1 (apparel). Additive only — 8 new tables, no existing
-- table altered. Design: docs/audits/VIRTUAL_TRY_ON_DESIGN.md. Rollback: DROP the
-- 8 try_on_* tables in reverse FK order.

CREATE TABLE "public"."try_on_providers" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "baseUrl" TEXT,
    "authType" TEXT NOT NULL DEFAULT 'NONE',
    "supportedTypes" JSONB NOT NULL DEFAULT '["APPAREL"]',
    "priority" INTEGER NOT NULL DEFAULT 100,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "fallbackProviderId" TEXT,
    "timeoutMs" INTEGER NOT NULL DEFAULT 30000,
    "mockConfig" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "try_on_providers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."try_on_provider_credentials" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "environment" "public"."Environment" NOT NULL DEFAULT 'PRODUCTION',
    "apiKey" TEXT,
    "apiSecret" TEXT,
    "headerName" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "try_on_provider_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."category_try_on_configs" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "tryOnType" TEXT NOT NULL DEFAULT 'APPAREL',
    "providerId" TEXT,
    "fallbackProviderId" TEXT,
    "freeTriesPerMonth" INTEGER,
    "assetPolicy" JSONB NOT NULL DEFAULT '{"required":["GARMENT_IMAGE"]}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "category_try_on_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."product_try_on_assets" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "assetType" TEXT NOT NULL,
    "r2Key" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "meta" JSONB,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_try_on_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_try_on_photos" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "r2Key" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "consentVersion" TEXT NOT NULL,
    "consentAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_try_on_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."try_on_reservations" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "tryOnType" TEXT NOT NULL,
    "photoId" TEXT NOT NULL,
    "providerId" TEXT,
    "pool" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'HELD',
    "providerJobId" TEXT,
    "failureReason" TEXT,
    "heldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "try_on_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."try_on_renders" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "providerJobId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "resultKey" TEXT,
    "resultThumbKey" TEXT,
    "latencyMs" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "try_on_renders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."try_on_credit_ledger" (
    "id" TEXT NOT NULL,
    "pool" TEXT NOT NULL,
    "vendorId" TEXT,
    "userId" TEXT,
    "periodKey" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "reservationId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "actorUserId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "try_on_credit_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "try_on_providers_key_key" ON "public"."try_on_providers"("key");
CREATE INDEX "try_on_providers_isActive_priority_idx" ON "public"."try_on_providers"("isActive", "priority");
CREATE UNIQUE INDEX "try_on_provider_credentials_providerId_environment_key" ON "public"."try_on_provider_credentials"("providerId", "environment");
CREATE UNIQUE INDEX "category_try_on_configs_categoryId_key" ON "public"."category_try_on_configs"("categoryId");
CREATE INDEX "product_try_on_assets_productId_status_idx" ON "public"."product_try_on_assets"("productId", "status");
CREATE INDEX "user_try_on_photos_userId_idx" ON "public"."user_try_on_photos"("userId");
CREATE INDEX "user_try_on_photos_expiresAt_idx" ON "public"."user_try_on_photos"("expiresAt");
CREATE UNIQUE INDEX "try_on_reservations_idempotencyKey_key" ON "public"."try_on_reservations"("idempotencyKey");
CREATE INDEX "try_on_reservations_userId_createdAt_idx" ON "public"."try_on_reservations"("userId", "createdAt");
CREATE INDEX "try_on_reservations_vendorId_createdAt_idx" ON "public"."try_on_reservations"("vendorId", "createdAt");
CREATE INDEX "try_on_reservations_status_expiresAt_idx" ON "public"."try_on_reservations"("status", "expiresAt");
CREATE UNIQUE INDEX "try_on_renders_reservationId_key" ON "public"."try_on_renders"("reservationId");
CREATE INDEX "try_on_renders_status_createdAt_idx" ON "public"."try_on_renders"("status", "createdAt");
CREATE UNIQUE INDEX "try_on_credit_ledger_idempotencyKey_key" ON "public"."try_on_credit_ledger"("idempotencyKey");
CREATE INDEX "try_on_credit_ledger_vendorId_pool_periodKey_idx" ON "public"."try_on_credit_ledger"("vendorId", "pool", "periodKey");
CREATE INDEX "try_on_credit_ledger_userId_pool_periodKey_idx" ON "public"."try_on_credit_ledger"("userId", "pool", "periodKey");
CREATE INDEX "try_on_credit_ledger_pool_periodKey_idx" ON "public"."try_on_credit_ledger"("pool", "periodKey");
CREATE INDEX "try_on_credit_ledger_reservationId_idx" ON "public"."try_on_credit_ledger"("reservationId");
ALTER TABLE "public"."try_on_providers" ADD CONSTRAINT "try_on_providers_fallbackProviderId_fkey" FOREIGN KEY ("fallbackProviderId") REFERENCES "public"."try_on_providers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_provider_credentials" ADD CONSTRAINT "try_on_provider_credentials_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "public"."try_on_providers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."category_try_on_configs" ADD CONSTRAINT "category_try_on_configs_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "public"."categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."category_try_on_configs" ADD CONSTRAINT "category_try_on_configs_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "public"."try_on_providers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "public"."category_try_on_configs" ADD CONSTRAINT "category_try_on_configs_fallbackProviderId_fkey" FOREIGN KEY ("fallbackProviderId") REFERENCES "public"."try_on_providers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "public"."product_try_on_assets" ADD CONSTRAINT "product_try_on_assets_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."user_try_on_photos" ADD CONSTRAINT "user_try_on_photos_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_reservations" ADD CONSTRAINT "try_on_reservations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_reservations" ADD CONSTRAINT "try_on_reservations_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "public"."vendors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_reservations" ADD CONSTRAINT "try_on_reservations_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_reservations" ADD CONSTRAINT "try_on_reservations_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "public"."user_try_on_photos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_reservations" ADD CONSTRAINT "try_on_reservations_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "public"."try_on_providers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_renders" ADD CONSTRAINT "try_on_renders_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "public"."try_on_reservations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_renders" ADD CONSTRAINT "try_on_renders_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "public"."try_on_providers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_credit_ledger" ADD CONSTRAINT "try_on_credit_ledger_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "public"."vendors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_credit_ledger" ADD CONSTRAINT "try_on_credit_ledger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public"."try_on_credit_ledger" ADD CONSTRAINT "try_on_credit_ledger_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "public"."try_on_reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
