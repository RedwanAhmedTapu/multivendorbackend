// src/modules/vendor-storage/storage-purchase.controller.ts
// Public gateway callbacks for storage purchases — no login (server-to-server
// + browser redirects). Every handler re-verifies with the gateway API; the
// redirect response only displays the outcome.

import type { Request, Response } from "express";
import { verifyPurchase, type StorageCallbackOutcome } from "./storage-purchase.service.ts";

function redirectFor(res: Response, outcome: StorageCallbackOutcome, tranId: unknown) {
  const ref = typeof tranId === "string" && /^[A-Za-z0-9]{1,64}$/.test(tranId) ? `&ref=${tranId}` : "";
  const path = outcome === "paid" ? "success" : outcome === "failed" ? "failed" : outcome === "cancelled" ? "cancelled" : "pending";
  const base = (process.env.FRONTEND_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  res.redirect(303, `${base}/vendor-dashboard/vendor-storage?payment=${path}${ref}`);
}

export class StoragePurchaseController {
  async sslcommerzIpn(req: Request, res: Response) {
    try {
      await verifyPurchase("sslcommerz", req.body?.tran_id, { valId: req.body?.val_id });
    } catch { /* never leak; IPN retries are safe (idempotent) */ }
    res.status(200).send("OK");
  }

  gatewayReturn(gateway: string) {
    return async (req: Request, res: Response) => {
      const tranId = req.body?.tran_id ?? req.query?.tran_id ?? req.query?.merchantTransactionId ?? req.query?.invoice_number;
      const valId = req.body?.val_id ?? req.query?.val_id;
      try {
        const outcome = await verifyPurchase(gateway, tranId, { valId });
        redirectFor(res, outcome, tranId);
      } catch {
        redirectFor(res, "pending", tranId);
      }
    };
  }
}
