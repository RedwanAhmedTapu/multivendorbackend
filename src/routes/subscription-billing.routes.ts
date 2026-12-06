// src/routes/subscription-billing.routes.ts
//
// PUBLIC gateway callbacks for vendor plan checkout (/api/subscription-billing).
// No login: gateways call server-to-server and browser redirects may lack the
// token. Every handler re-verifies with the gateway's own API inside
// subscriptionService.handlePaymentCallback before anything changes; the
// redirect only displays the result on the vendor's Subscription page.

import { Router, urlencoded } from "express";
import { subscriptionService } from "../modules/subscriptions/subscription.service.ts";

const RESULT_PAGE = "/vendor-dashboard/subscription";

function redirectFor(res: { redirect: (url: string) => void }, outcome: string, tranId: unknown) {
  const front = (process.env.FRONTEND_URL ?? "").replace(/\/+$/, "");
  const result = outcome === "unknown" ? "failed" : outcome;
  const ref = typeof tranId === "string" && /^[A-Za-z0-9]{1,64}$/.test(tranId) ? `&ref=${tranId}` : "";
  return res.redirect(`${front}${RESULT_PAGE}?result=${result}${ref}`);
}

/**
 * EPS redirects with `?Status=Success&MerchantTransactionId=...` (capitalised)
 * and pads some keys with spaces (`EPSTransactionId%20=...`), so match keys
 * case-insensitively and trimmed instead of assuming one exact spelling.
 */
function paramCI(src: unknown, name: string): string | null {
  if (!src || typeof src !== "object") return null;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (k.trim().toLowerCase() !== want) continue;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}
const epsTranId = (req: { query?: unknown; body?: unknown }) =>
  paramCI(req.query, "MerchantTransactionId") ?? paramCI(req.body, "MerchantTransactionId");

export const subscriptionCallbackRoutes = Router();
// SSLCommerz / EPS post form bodies.
subscriptionCallbackRoutes.use(urlencoded({ extended: false, limit: "64kb" }));

subscriptionCallbackRoutes.post("/sslcommerz/ipn", async (req, res) => {
  try {
    const outcome = await subscriptionService().handlePaymentCallback("SSLCOMMERZ", req.body?.tran_id, { valId: req.body?.val_id });
    res.status(200).json({ received: true, outcome });
  } catch {
    res.status(200).json({ received: true, outcome: "pending" });
  }
});

for (const p of ["success", "fail", "cancel"]) {
  subscriptionCallbackRoutes.get(`/sslcommerz/${p}`, async (req, res) => {
    const tranId = req.body?.tran_id ?? req.query?.tran_id;
    try {
      redirectFor(res, await subscriptionService().handlePaymentCallback("SSLCOMMERZ", tranId, { valId: req.body?.val_id ?? req.query?.val_id }), tranId);
    } catch {
      redirectFor(res, "pending", tranId);
    }
  });
  subscriptionCallbackRoutes.post(`/sslcommerz/${p}`, async (req, res) => {
    const tranId = req.body?.tran_id ?? req.query?.tran_id;
    try {
      redirectFor(res, await subscriptionService().handlePaymentCallback("SSLCOMMERZ", tranId, { valId: req.body?.val_id ?? req.query?.val_id }), tranId);
    } catch {
      redirectFor(res, "pending", tranId);
    }
  });
  subscriptionCallbackRoutes.get(`/eps/${p}`, async (req, res) => {
    const tranId = epsTranId(req);
    try {
      redirectFor(res, await subscriptionService().handlePaymentCallback("EPS", tranId), tranId);
    } catch {
      redirectFor(res, "pending", tranId);
    }
  });
  subscriptionCallbackRoutes.post(`/eps/${p}`, async (req, res) => {
    const tranId = epsTranId(req);
    try {
      redirectFor(res, await subscriptionService().handlePaymentCallback("EPS", tranId), tranId);
    } catch {
      redirectFor(res, "pending", tranId);
    }
  });
}

subscriptionCallbackRoutes.get("/paystation/callback", async (req, res) => {
  const tranId = req.query?.invoice_number ?? req.body?.invoice_number;
  try {
    redirectFor(res, await subscriptionService().handlePaymentCallback("PAYSTATION", tranId), tranId);
  } catch {
    redirectFor(res, "pending", tranId);
  }
});
subscriptionCallbackRoutes.post("/paystation/callback", async (req, res) => {
  const tranId = req.query?.invoice_number ?? req.body?.invoice_number;
  try {
    redirectFor(res, await subscriptionService().handlePaymentCallback("PAYSTATION", tranId), tranId);
  } catch {
    redirectFor(res, "pending", tranId);
  }
});
