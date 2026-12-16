// src/modules/ads/ads-payment.controller.ts
// Public gateway callbacks for ad payments — no login (server-to-server +
// browser redirects). Every handler re-verifies with the gateway API; the
// redirect response only displays the outcome.

import type { Request, Response } from "express";
import { handleCallback, type CallbackOutcome } from "./ads-payment.service.ts";

function redirectFor(res: Response, outcome: CallbackOutcome, tranId: unknown, base: string) {
  const ref = typeof tranId === "string" && /^[A-Za-z0-9]{1,64}$/.test(tranId) ? `&ref=${tranId}` : "";
  const path = outcome === "paid" ? "success" : outcome === "failed" ? "failed" : outcome === "cancelled" ? "cancelled" : "pending";
  res.redirect(303, `${base}/vendor-dashboard/advertisements/wallet?payment=${path}${ref}`);
}

export class AdsPaymentController {
  private frontendBase() {
    return (process.env.FRONTEND_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  }

  async sslcommerzIpn(req: Request, res: Response) {
    try {
      await handleCallback("SSLCOMMERZ", req.body?.tran_id, { valId: req.body?.val_id });
      res.status(200).send("OK");
    } catch { res.status(200).send("OK"); } // never leak; IPN retries are safe (idempotent)
  }

  gatewayReturn(gateway: string) {
    return async (req: Request, res: Response) => {
      const tranId = req.body?.tran_id ?? req.query?.tran_id ?? req.query?.merchantTransactionId ?? req.query?.invoice_number;
      const valId = req.body?.val_id ?? req.query?.val_id;
      try {
        const outcome = await handleCallback(gateway, tranId, { valId });
        redirectFor(res, outcome, tranId, this.frontendBase());
      } catch {
        redirectFor(res, "pending", tranId, this.frontendBase());
      }
    };
  }
}
