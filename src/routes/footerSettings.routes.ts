// src/routes/footerSettings.routes.ts
import { Router } from "express";
import {
  getFooterSettings,
  getFooterSettingsById,
  createFooterSettings,
  updateFooterSettings,
  updateFooterSettingsById,
  deleteFooterSettings,
  deleteFooterSettingsById,
  addFooterColumn,
  updateFooterColumn,
  deleteFooterColumn,
  addFooterElement,
  updateFooterElement,
  deleteFooterElement,
} from "../controllers/footerSettings.controller.ts";
import { authenticateUser, authorizeRoles } from "../middlewares/auth.middleware.ts";
import { blockVendorEmployees, requirePermission } from "../middlewares/permission.middleware.ts";

const router = Router();

// Footer settings are platform appearance config — same staff gate as theme
// palette management: ADMIN passes, EMPLOYEE needs the themeManagement grant,
// vendor staff are blocked. Public storefront reads stay unauthenticated.
const footerAdmin = [
  authenticateUser,
  authorizeRoles("ADMIN", "EMPLOYEE"),
  blockVendorEmployees,
  requirePermission("themeManagement"),
];

// ===== FOOTER SETTINGS ROUTES =====
// Public route - Get active footer settings (storefront footer render)
router.get("/", getFooterSettings);

// ===== PROTECTED ROUTES — admin staff only =====
router.post("/", ...footerAdmin, createFooterSettings);
router.put("/", ...footerAdmin, updateFooterSettings);
router.delete("/", ...footerAdmin, deleteFooterSettings);

// Routes with ID parameter
router.get("/:id", ...footerAdmin, getFooterSettingsById);
router.put("/:id", ...footerAdmin, updateFooterSettingsById);
router.delete("/:id", ...footerAdmin, deleteFooterSettingsById);

// ===== COLUMN MANAGEMENT ROUTES =====
router.post("/:footerSettingsId/columns", ...footerAdmin, addFooterColumn);
router.put("/columns/:columnId", ...footerAdmin, updateFooterColumn);
router.delete("/columns/:columnId", ...footerAdmin, deleteFooterColumn);

// ===== ELEMENT MANAGEMENT ROUTES =====
router.post("/columns/:columnId/elements", ...footerAdmin, addFooterElement);
router.put("/elements/:elementId", ...footerAdmin, updateFooterElement);
router.delete("/elements/:elementId", ...footerAdmin, deleteFooterElement);

export default router;
