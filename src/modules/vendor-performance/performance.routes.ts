// src/modules/vendor-performance/performance.routes.ts
//
// Phase 2 read-only surface.
//   Vendor: GET /api/vendor-performance/me  — its own snapshot only; the
//           vendor id comes from the session, never from the request.
//   Admin:  GET /api/admin/vendor-performance — newest snapshot day, paginated.
//
// No write route exists: snapshots and KYC verdicts are job output.

import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../../middlewares/auth.middleware.ts";
import {
  blockVendorEmployees,
  requirePermission,
  requireVendorPermission,
} from "../../middlewares/permission.middleware.ts";
import { VendorPerformanceController } from "./performance.controller.ts";

export const vendorPerformanceRouter = Router();
vendorPerformanceRouter.use(authenticateUser, requireVendorPermission("analytics"));
vendorPerformanceRouter.get("/me", VendorPerformanceController.getMine);

export const adminVendorPerformanceRouter = Router();
adminVendorPerformanceRouter.use(
  authenticateUser,
  authorizeRoles("ADMIN", "EMPLOYEE"),
  blockVendorEmployees,
  requirePermission("analytics"),
);
adminVendorPerformanceRouter.get("/", VendorPerformanceController.adminList);
