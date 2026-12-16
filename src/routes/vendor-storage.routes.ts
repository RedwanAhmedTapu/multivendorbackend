// src/routes/vendor-storage.routes.ts
import { Router } from "express";
import { vendorStorageController } from "../controllers/vendor-storage.controller.ts";
import { authenticateUser, authorizeRoles } from "../middlewares/auth.middleware.ts";
import { imageUpload } from "../middlewares/up.middleware.ts";

const router = Router();

// All routes require authentication
router.use(authenticateUser);

// ---------------- Vendor routes ----------------
router.post(
  "/upload",
  authorizeRoles("VENDOR"),
  imageUpload("product", "VENDOR"),
  vendorStorageController.uploadFile
);

router.post(
  "/upload-multiple",
  authorizeRoles("VENDOR"),
  imageUpload("product", "VENDOR", undefined, 10),
  vendorStorageController.uploadMultipleFiles
);

router.delete(
  "/files/:fileId",
  authorizeRoles("VENDOR"),
  vendorStorageController.deleteFile
);

// ── Image lifecycle (store editor) ────────────────────────────────────────
// claim  : bind an uploaded object to a component config (makes it deletable)
// delete : remove the object only when nothing references it any more
// cleanup: list deletions that are still waiting for R2 confirmation
router.post(
  "/images/claim",
  authorizeRoles("VENDOR"),
  vendorStorageController.claimImage
);
router.post(
  "/images/delete",
  authorizeRoles("VENDOR"),
  vendorStorageController.deleteImage
);
router.get(
  "/images/cleanup",
  authorizeRoles("VENDOR"),
  vendorStorageController.listCleanupJobs
);

// routes/vendor-storage.routes.ts — add
router.get(
  "/r2/product-images",
  authorizeRoles("VENDOR"),
  vendorStorageController.getProductImagesFromR2
);
router.get(
  "/stats",
  authorizeRoles("VENDOR"),
  vendorStorageController.getStorageStats
);

router.post(
  "/check-quota",
  authorizeRoles("VENDOR"),
  vendorStorageController.checkQuota
);

router.post(
  "/purchase",
  authorizeRoles("VENDOR"),
  // Storage is paid: /purchase now starts a gateway checkout (planKey), it no
  // longer grants quota for free. The old {additionalGB} body is rejected.
  vendorStorageController.storageCheckout
);

// Storage plan catalog + gateway checkout (paid quota grants).
router.get(
  "/plans",
  authorizeRoles("VENDOR"),
  vendorStorageController.getStoragePlans
);

router.post(
  "/checkout",
  authorizeRoles("VENDOR"),
  vendorStorageController.storageCheckout
);

router.post(
  "/sync-payments",
  authorizeRoles("VENDOR"),
  vendorStorageController.syncStoragePayments
);

router.get(
  "/files",
  authorizeRoles("VENDOR"),
  vendorStorageController.getVendorFiles
);

// ---------------- Admin routes ----------------
router.post(
  "/admin/calculate-charges",
  authorizeRoles("ADMIN"),
  vendorStorageController.calculateMonthlyCharges
);

/** Retry every due R2 deletion that could not be confirmed. Idempotent. */
router.post(
  "/admin/cleanup-sweep",
  authorizeRoles("ADMIN"),
  vendorStorageController.runCleanupSweep
);


export default router;