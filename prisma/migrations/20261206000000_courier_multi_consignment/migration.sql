-- Bug-3 fix: allow multiple active consignments per (VendorOrder, warehouse).
-- 1) consignmentNo: NOT NULL DEFAULT 1 — every existing row backfills to 1,
--    new bookings take max(active consignmentNo)+1 (assigned in app code).
ALTER TABLE "courier_orders" ADD COLUMN "consignmentNo" INTEGER NOT NULL DEFAULT 1;
CREATE INDEX "courier_orders_vendorOrderId_warehouseId_consignmentNo_idx"
  ON "courier_orders"("vendorOrderId", "warehouseId", "consignmentNo");

-- 2) Replace the one-active-consignment-per-warehouse guard with a
--    per-consignment guard: at most one ACTIVE REGULAR shipment per
--    (vendorOrder, warehouse, consignmentNo). Different consignment numbers
--    may now coexist; cancelled rows still don't block re-booking.
DROP INDEX IF EXISTS "courier_orders_active_regular_vendor_warehouse_key";
CREATE UNIQUE INDEX "courier_orders_active_regular_vendor_warehouse_key"
  ON "courier_orders"("vendorOrderId", "warehouseId", "consignmentNo")
  WHERE "shipmentKind" = 'REGULAR' AND "status" <> 'CANCELLED';
