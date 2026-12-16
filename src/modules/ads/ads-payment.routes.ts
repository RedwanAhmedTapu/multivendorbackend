// src/modules/ads/ads-payment.routes.ts
// PUBLIC gateway callbacks for advertisement payments, mounted at
// /api/ads-payments. Mirrors pos-billing callback routes: no auth, form
// bodies for SSLCommerz, every handler re-verifies server-side.

import { Router, urlencoded } from "express";
import { AdsPaymentController } from "./ads-payment.controller.ts";

const c = new AdsPaymentController();
export const adsPaymentCallbackRoutes = Router();
adsPaymentCallbackRoutes.use(urlencoded({ extended: false, limit: "64kb" }));

adsPaymentCallbackRoutes.post("/sslcommerz/ipn", c.sslcommerzIpn.bind(c));
for (const p of ["success", "fail", "cancel"]) {
  adsPaymentCallbackRoutes.post(`/sslcommerz/${p}`, c.gatewayReturn("SSLCOMMERZ"));
  adsPaymentCallbackRoutes.get(`/sslcommerz/${p}`, c.gatewayReturn("SSLCOMMERZ"));
  adsPaymentCallbackRoutes.get(`/eps/${p}`, c.gatewayReturn("EPS"));
  adsPaymentCallbackRoutes.post(`/eps/${p}`, c.gatewayReturn("EPS"));
}
adsPaymentCallbackRoutes.get("/paystation/callback", c.gatewayReturn("PAYSTATION"));
adsPaymentCallbackRoutes.post("/paystation/callback", c.gatewayReturn("PAYSTATION"));

export default adsPaymentCallbackRoutes;
