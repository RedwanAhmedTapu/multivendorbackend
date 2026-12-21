ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestReason" TEXT;
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestStatus" TEXT;
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestAt" TIMESTAMP(3);
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestById" TEXT;
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestDecidedAt" TIMESTAMP(3);
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "cancelRequestDecidedBy" TEXT;
