// Admin Commission module — /api/admin/commission
// Reads: ADMIN or admin-side staff with orderManagement (vendor accounts are
// never allowed — commission data spans every vendor).
// Writes are ADMIN-only. Every rate write appends to commission_rate_history.
import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../middlewares/auth.middleware.ts";
import { blockVendorEmployees, requirePermission } from "../middlewares/permission.middleware.ts";
import { CommissionController } from "../controllers/commission.controller.ts";

const router = Router();
const controller = new CommissionController();

router.use(authenticateUser);
const adminOnly = [authorizeRoles("ADMIN")];
const canRead = [authorizeRoles("ADMIN", "EMPLOYEE"), blockVendorEmployees, requirePermission("orderManagement")];

router.get("/overview", ...canRead, controller.overview);
router.get("/settings", ...canRead, controller.getSettings);
router.put("/settings", ...adminOnly, controller.updateSetting);

router.get("/categories", ...canRead, controller.getCategories);
router.put("/categories/:categoryId", ...adminOnly, controller.setCategory);

router.get("/vendors", ...canRead, controller.listVendors);
router.get("/rate-check", ...canRead, controller.rateCheck);
router.get("/vendors/:vendorId/rate-check", ...canRead, controller.rateCheckVendor);
router.post("/vendors/bulk/preview", ...adminOnly, controller.bulkPreview);
router.post("/vendors/bulk", ...adminOnly, controller.bulkApply);
router.get("/vendors/:vendorId", ...canRead, controller.getVendor);
router.put("/vendors/:vendorId", ...adminOnly, controller.setVendor);
router.delete("/vendors/:vendorId/rate", ...adminOnly, controller.deleteVendorRate);
router.delete("/vendors/:vendorId/adjustment", ...adminOnly, controller.deleteVendorAdjustment);

router.get("/history", ...canRead, controller.history);

router.get("/excel/template", ...canRead, controller.excelTemplate);
router.post("/excel/preview", ...adminOnly, controller.excelPreview);
router.post("/excel/apply", ...adminOnly, controller.excelApply);

router.get("/badges", ...canRead, controller.listBadges);
router.get("/badges/:badgeId/rate-check", ...canRead, controller.rateCheckBadge);
router.post("/badges", ...adminOnly, controller.createBadge);
router.put("/badges/:badgeId", ...adminOnly, controller.updateBadge);
router.put("/badges/:badgeId/rule", ...adminOnly, controller.setRule);
router.put("/badges/:badgeId/overrides", ...adminOnly, controller.setOverride);
router.delete("/badges/:badgeId/overrides/:categoryId", ...adminOnly, controller.deleteOverride);
router.post("/badges/:badgeId/assign", ...adminOnly, controller.assign);
router.delete("/badges/:badgeId/assign/:vendorId", ...adminOnly, controller.unassign);
router.put("/badges/:badgeId/assign/:vendorId", ...adminOnly, controller.setAssignmentExpiry);
router.get("/badges/:badgeId/eligibility", ...canRead, controller.eligibility);
router.post("/badges/:badgeId/recalculate", ...adminOnly, controller.recalculate);

export default router;
