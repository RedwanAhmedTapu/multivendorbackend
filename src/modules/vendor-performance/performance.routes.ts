// src/modules/vendor-performance/performance.routes.ts
//
// Phase 2 read surface + Phase 3.5 admin write surface.
//   Vendor: GET /api/vendor-performance/me — its own snapshot only; the vendor
//           id comes from the session, never from the request. Hidden behind
//           VENDOR_PERFORMANCE_VISIBLE_TO_VENDORS (default off ⇒ 403).
//   Admin:  /api/admin/vendor-performance — list, distribution, manual run,
//           expiry tracking and score-config publish.
//
// Vendors can never write: snapshots and score config are admin/job output.

import type { Request, Response, NextFunction } from "express";
import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../../middlewares/auth.middleware.ts";
import {
  blockVendorEmployees,
  requirePermission,
  requireVendorPermission,
} from "../../middlewares/permission.middleware.ts";
import { vendorPerformanceVisibleToVendors } from "./performance.config.ts";
import { VendorPerformanceController } from "./performance.controller.ts";

function requireVendorPerformanceVisible(_req: Request, res: Response, next: NextFunction) {
  if (!vendorPerformanceVisibleToVendors()) {
    res.status(403).json({
      success: false,
      message: "Vendor performance is not available yet",
    });
    return;
  }
  next();
}

export const vendorPerformanceRouter = Router();
vendorPerformanceRouter.use(authenticateUser, requireVendorPermission("analytics"));
vendorPerformanceRouter.get(
  "/me",
  requireVendorPerformanceVisible,
  VendorPerformanceController.getMine,
);

export const adminVendorPerformanceRouter = Router();
adminVendorPerformanceRouter.use(
  authenticateUser,
  authorizeRoles("ADMIN", "EMPLOYEE"),
  blockVendorEmployees,
  requirePermission("analytics"),
);
adminVendorPerformanceRouter.get("/", VendorPerformanceController.adminList);
adminVendorPerformanceRouter.get("/distribution", VendorPerformanceController.distribution);
adminVendorPerformanceRouter.post("/run", VendorPerformanceController.runSnapshot);
adminVendorPerformanceRouter.post("/run-all", VendorPerformanceController.runAllSnapshots);
adminVendorPerformanceRouter.get("/kyc-queue", VendorPerformanceController.kycQueue);
adminVendorPerformanceRouter.get("/expiry-missing", VendorPerformanceController.expiryMissing);
adminVendorPerformanceRouter.get("/vendors/:vendorId/history", VendorPerformanceController.vendorHistory);
adminVendorPerformanceRouter.get("/vendors/:vendorId/catalog", VendorPerformanceController.vendorCatalog);
adminVendorPerformanceRouter.get("/vendors/:vendorId/kyc", VendorPerformanceController.vendorKyc);
adminVendorPerformanceRouter.patch(
  "/documents/:documentId/expiry",
  VendorPerformanceController.setDocumentExpiry,
);
adminVendorPerformanceRouter.get("/config", VendorPerformanceController.getConfig);
adminVendorPerformanceRouter.get("/config/history", VendorPerformanceController.getConfigHistory);
adminVendorPerformanceRouter.post("/config", VendorPerformanceController.publishConfig);
