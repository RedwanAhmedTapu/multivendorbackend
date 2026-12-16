// src/modules/ads/ads.routes.ts
//
// Advertisement API, mounted at /api/ads.
//   /admin/*    — ADMIN + admin-side employees with advertisement* permissions
//   /vendor/*   — VENDOR owners + vendor staff with adManagement
//   /public/*   — storefront serving/click/impression (rate-limit at gateway)
//   /topups/:id/settle + /purchases/:id/settle — internal, called ONLY by the
//   verified payment layer (not exposed to clients).

import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../../middlewares/auth.middleware.ts";
import { blockVendorEmployees, requirePermission, requireVendorPermission } from "../../middlewares/permission.middleware.ts";
import * as c from "./ads.controller.ts";

export function createAdsRouter() {
  const router = Router();

  // ── vendor ──────────────────────────────────────────────────────────
  const vendor = Router();
  vendor.use(authenticateUser, requireVendorPermission("adManagement"));
  vendor.get("/campaigns", c.vendorList);
  vendor.post("/campaigns", c.vendorCreate);
  vendor.get("/campaigns/:id", c.vendorGet);
  vendor.patch("/campaigns/:id", c.vendorUpdate);
  vendor.post("/campaigns/:id/withdraw", c.vendorWithdraw);
  vendor.post("/campaigns/:id/cancel", c.vendorCancel);
  vendor.post("/campaigns/:id/pay", c.vendorPurchaseIntent);
  vendor.get("/wallet", c.vendorWallet);
  vendor.post("/wallet/topups", c.vendorTopup);
  vendor.get("/wallet/topups/:id", c.vendorTopupGet);
  vendor.get("/packages", c.vendorPackages);
  vendor.get("/placements", c.vendorPlacements);

  // ── admin ───────────────────────────────────────────────────────────
  const admin = Router();
  admin.use(authenticateUser, authorizeRoles("ADMIN", "EMPLOYEE"), blockVendorEmployees);
  admin.get("/campaigns", requirePermission("advertisementManagement"), c.adminList);
  admin.get("/campaigns/:id", requirePermission("advertisementManagement"), c.adminGet);
  admin.post("/campaigns/:id/approve", requirePermission("advertisementApproval"), c.adminApprove);
  admin.post("/campaigns/:id/reject", requirePermission("advertisementApproval"), c.adminReject);
  admin.post("/campaigns/:id/pause", requirePermission("advertisementApproval"), c.adminPause);
  admin.post("/campaigns/:id/resume", requirePermission("advertisementApproval"), c.adminResume);
  admin.post("/campaigns/:id/suspend", requirePermission("advertisementApproval"), c.adminSuspend);
  admin.patch("/campaigns/:id/priority", requirePermission("advertisementManagement"), c.adminPriority);
  admin.get("/packages", requirePermission("advertisementManagement"), c.adminPackages);
  admin.put("/packages/:id", requirePermission("advertisementManagement"), c.adminPackageUpsert);
  admin.post("/packages", requirePermission("advertisementManagement"), (req, res) => { req.params.id = "new"; c.adminPackageUpsert(req, res); });
  admin.delete("/packages/:id", requirePermission("advertisementManagement"), c.adminPackageDelete);
  admin.get("/placements", requirePermission("advertisementManagement"), c.adminPlacements);
  admin.put("/placements/:placement", requirePermission("advertisementManagement"), c.adminPlacementUpsert);
  admin.get("/pricing/cpc", requirePermission("advertisementManagement"), c.adminCpcGet);
  admin.put("/pricing/cpc", requirePermission("advertisementManagement"), c.adminCpcSet);

  // ── public storefront ───────────────────────────────────────────────
  const pub = Router();
  pub.get("/serve", c.publicServe);
  pub.post("/click", c.publicClick);
  pub.post("/impressions", c.publicImpressions);

  router.use("/vendor", vendor);
  router.use("/admin", admin);
  router.use("/public", pub);
  return router;
}

export default createAdsRouter();
