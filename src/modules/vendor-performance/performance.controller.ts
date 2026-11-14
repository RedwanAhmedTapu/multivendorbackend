// src/modules/vendor-performance/performance.controller.ts
//
// Phase 2 read endpoints. The vendor id always comes from the session
// (requireVendorPermission puts it on req.vendorScope); no request field can
// select another vendor.

import type { Response } from "express";
import type { AuthRequest } from "../../middlewares/auth.middleware.ts";
import { vendorPerformanceReadService } from "./performance.read.service.ts";

export const VendorPerformanceController = {
  async getMine(req: AuthRequest, res: Response) {
    const vendorId = req.user?.vendorId;
    if (!vendorId) {
      return res.status(403).json({ success: false, message: "Vendor access only" });
    }

    try {
      const data = await vendorPerformanceReadService.getVendorSnapshot(vendorId);
      return res.json({
        success: true,
        data,
        ...(data ? {} : { message: "No performance snapshot yet" }),
      });
    } catch (error: any) {
      console.error("VendorPerformanceController.getMine error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to load vendor performance",
      });
    }
  },

  async adminList(req: AuthRequest, res: Response) {
    try {
      const page = Number.parseInt(String(req.query.page ?? "1"), 10);
      const limit = Number.parseInt(String(req.query.limit ?? "20"), 10);
      const data = await vendorPerformanceReadService.listAdmin({
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 20,
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        grade: typeof req.query.grade === "string" ? req.query.grade : undefined,
        kycStatus: typeof req.query.kycStatus === "string" ? req.query.kycStatus : undefined,
      });
      return res.json({ success: true, ...data });
    } catch (error: any) {
      console.error("VendorPerformanceController.adminList error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to load vendor performance snapshots",
      });
    }
  },
};
