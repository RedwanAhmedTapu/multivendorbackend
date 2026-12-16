// src/modules/ads/ads.controller.ts
import type { Request, Response } from "express";
import * as svc from "./ads.service.ts";

const vendorId = (req: Request) => (req as any).user?.vendorId as string | undefined;
const actorId = (req: Request) => String((req as any).user?.employeeId || (req as any).user?.id || "");
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try { res.json({ success: true, data: await fn(req, res) }); }
    catch (e: any) { res.status(e?.status || 400).json({ success: false, error: e?.message || "Error" }); }
  };

// ── vendor ───────────────────────────────────────────────────────────────
export const vendorList = wrap(async (req) => svc.vendorListAds(vendorId(req)!, req.query));
export const vendorGet = wrap(async (req) => svc.vendorGetAd(vendorId(req)!, String(req.params.id)));
export const vendorCreate = wrap(async (req) => svc.vendorCreateAd(vendorId(req)!, req.body));
export const vendorUpdate = wrap(async (req) => svc.vendorUpdateAd(vendorId(req)!, String(req.params.id), req.body));
export const vendorWithdraw = wrap(async (req) => svc.vendorWithdrawAd(vendorId(req)!, String(req.params.id)));
export const vendorCancel = wrap(async (req) => svc.vendorCancelAd(vendorId(req)!, String(req.params.id)));
export const vendorWallet = wrap(async (req) => svc.vendorGetWallet(vendorId(req)!));
export const vendorTopup = wrap(async (req) => {
  const { startTopupCheckout } = await import("./ads-payment.service.ts");
  return startTopupCheckout(vendorId(req)!, { rawId: String((req as any).user?.rawId || (req as any).user?.id || "") }, req.body);
});
export const vendorTopupGet = wrap(async (req) => svc.vendorGetTopup(String(req.params.id), vendorId(req)!));
export const vendorPurchaseIntent = wrap(async (req) => {
  const { startPurchaseCheckout } = await import("./ads-payment.service.ts");
  return startPurchaseCheckout(vendorId(req)!, { rawId: String((req as any).user?.rawId || (req as any).user?.id || "") }, String(req.params.id));
});
export const vendorPackages = wrap(async () => svc.adminListPackages().then((p) => p.filter((x: any) => x.isActive)));
export const vendorPlacements = wrap(async () => svc.adminListPlacements().then((p) => p.filter((x: any) => x.isActive)));

// ── admin ────────────────────────────────────────────────────────────────
export const adminList = wrap(async (req) => svc.adminListAds(req.query));
export const adminGet = wrap(async (req) => svc.adminGetAd(String(req.params.id)));
export const adminApprove = wrap(async (req) => svc.adminReviewAd(String(req.params.id), "approve", { id: actorId(req) }));
export const adminReject = wrap(async (req) => svc.adminReviewAd(String(req.params.id), "reject", { id: actorId(req) }, String(req.body?.reason || "")));
export const adminPause = wrap(async (req) => svc.adminSetAdStatus(String(req.params.id), "pause", actorId(req), req.body?.reason));
export const adminResume = wrap(async (req) => svc.adminSetAdStatus(String(req.params.id), "resume", actorId(req)));
export const adminSuspend = wrap(async (req) => svc.adminSetAdStatus(String(req.params.id), "suspend", actorId(req), req.body?.reason));
export const adminPriority = wrap(async (req) => svc.adminSetPriority(String(req.params.id), req.body?.manualPriority ?? null));
export const adminPackages = wrap(async () => svc.adminListPackages());
export const adminPackageUpsert = wrap(async (req) => svc.adminUpsertPackage(req.params.id === "new" ? null : String(req.params.id), req.body));
export const adminPackageDelete = wrap(async (req) => svc.adminDeletePackage(String(req.params.id)));
export const adminPlacements = wrap(async () => svc.adminListPlacements());
export const adminPlacementUpsert = wrap(async (req) => svc.adminUpsertPlacement(String(req.params.placement), req.body));
export const adminCpcGet = wrap(async () => svc.adminGetCpcConfig());
export const adminCpcSet = wrap(async (req) => svc.adminSetCpcConfig(req.body));

// ── public ───────────────────────────────────────────────────────────────
export const publicServe = wrap(async (req) => ({
  ads: await svc.serveAds(String(req.query.placement || ""), Number(req.query.limit) || 10),
}));
export const publicClick = wrap(async (req) =>
  svc.recordClick({
    adCampaignId: String(req.body?.adCampaignId || ""),
    productId: req.body?.productId ? String(req.body.productId) : null,
    viewerKey: String(req.body?.viewerKey || "anon"),
  }));
export const publicImpressions = wrap(async (req) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 50) : [];
  await svc.recordImpressions(items.map((i: any) => ({ adCampaignId: String(i.adCampaignId || ""), productId: i.productId ? String(i.productId) : null })).filter((i: any) => i.adCampaignId));
  return { ok: true };
});
