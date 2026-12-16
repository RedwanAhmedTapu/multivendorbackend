// src/modules/vendor-storage/storage-purchase.routes.ts
// PUBLIC gateway callbacks for storage purchases, mounted at
// /api/storage-payments. Mirrors ads-payment.routes: no auth, form bodies
// for SSLCommerz, every handler re-verifies server-side.

import { Router, urlencoded } from "express";
import { StoragePurchaseController } from "./storage-purchase.controller.ts";

const c = new StoragePurchaseController();
export const storagePaymentCallbackRoutes = Router();
storagePaymentCallbackRoutes.use(urlencoded({ extended: false, limit: "64kb" }));

storagePaymentCallbackRoutes.post("/sslcommerz/ipn", c.sslcommerzIpn.bind(c));
for (const p of ["success", "fail", "cancel"]) {
  storagePaymentCallbackRoutes.post(`/sslcommerz/${p}`, c.gatewayReturn("sslcommerz"));
  storagePaymentCallbackRoutes.get(`/sslcommerz/${p}`, c.gatewayReturn("sslcommerz"));
  storagePaymentCallbackRoutes.get(`/eps/${p}`, c.gatewayReturn("eps"));
  storagePaymentCallbackRoutes.post(`/eps/${p}`, c.gatewayReturn("eps"));
}
storagePaymentCallbackRoutes.get("/paystation/callback", c.gatewayReturn("paystation"));
storagePaymentCallbackRoutes.post("/paystation/callback", c.gatewayReturn("paystation"));

export default storagePaymentCallbackRoutes;
