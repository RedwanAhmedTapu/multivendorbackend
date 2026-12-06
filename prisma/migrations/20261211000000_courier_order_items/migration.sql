-- Bug-3 follow-up: per-consignment item/quantity manifest.
-- Each CourierOrder (consignment) records exactly which OrderItem quantities
-- it was booked to carry, and how many were actually dispatched against it.
-- Used to (a) guard total shipped <= ordered across consignments and
-- (b) prevent double-booking qty already held by a live consignment.
CREATE TABLE "courier_order_items" (
    "id" TEXT NOT NULL,
    "courierOrderId" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "dispatchedQty" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "courier_order_items_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "courier_order_items_courierOrderId_idx" ON "courier_order_items"("courierOrderId");
CREATE INDEX "courier_order_items_orderItemId_idx" ON "courier_order_items"("orderItemId");
ALTER TABLE "courier_order_items" ADD CONSTRAINT "courier_order_items_courierOrderId_fkey"
  FOREIGN KEY ("courierOrderId") REFERENCES "courier_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "courier_order_items" ADD CONSTRAINT "courier_order_items_orderItemId_fkey"
  FOREIGN KEY ("orderItemId") REFERENCES "order_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
