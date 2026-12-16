// controllers/vendor-storage.controller.ts
import type { Request, Response } from "express";
import { vendorStorageService } from "../services/vendor-storage.service.ts";
import {
  assertComponentOwnership,
  claimImage,
  deleteImage,
  listOpenCleanupJobs,
  runCleanupSweep,
  StorageLifecycleError,
} from "../services/storage-lifecycle.service.ts";
import { listVendorProductImagesFromR2 } from "../lib/cloudflare-r2.ts";
import { storagePurchaseService } from "../modules/vendor-storage/storage-purchase.service.ts";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** Map a lifecycle error to an HTTP response; anything else becomes a 500. */
function lifecycleError(res: Response, error: unknown, fallback: string) {
  if (error instanceof StorageLifecycleError) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ success: false, message: fallback });
}

export class VendorStorageController {

  // Upload single file
  async uploadFile(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found"
        });
      }

      const file = req.file;
      if (!file) {
        return res.status(400).json({
          success: false,
          message: "No file uploaded"
        });
      }

      const fileType = file.mimetype.startsWith('image/') ? 'IMAGE' : 'DOCUMENT';

      const storageFile = await vendorStorageService.uploadFile({
        vendorId,
        file: file.buffer,
        fileName: file.originalname,
        contentType: file.mimetype,
        fileType,
        productId: req.body.productId,
        variantId: req.body.variantId,
        folderId: req.body.folderId || null,          
        documentType: req.body.documentType || null,  
      });

      res.json({
        success: true,
        file: {
          id: storageFile.id,
          fileName: storageFile.fileName,
          url: storageFile.r2Url,
          fileSize: storageFile.fileSize, 
          mimeType: storageFile.mimeType,
          folderId: storageFile.folderId,
        },
      });
    } catch (error: any) {
      console.error('File upload error:', error);
      const status = error.message.includes('quota')
        ? 403
        : error.message.includes('folder not found')
        ? 404
        : 500;
      res.status(status).json({
        success: false,
        message: error.message || "File upload failed",
      });
    }
  }

  // Upload multiple files
  async uploadMultipleFiles(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found"
        });
      }

      const files = req.files as Express.Multer.File[];
      if (!files || files.length === 0) {
        return res.status(400).json({
          success: false,
          message: "No files uploaded"
        });
      }

      const totalSize = files.reduce((sum, file) => sum + file.size, 0);

      const quotaCheck = await vendorStorageService.checkQuota(vendorId, totalSize);
      if (!quotaCheck.allowed) {
        return res.status(403).json({
          success: false,
          message: quotaCheck.reason,
          currentUsage: quotaCheck.currentUsage.toString(),
          totalQuota: quotaCheck.totalQuota.toString(),
          requiredSpace: totalSize,
        });
      }

      const folderId = req.body.folderId || null;
      const documentType = req.body.documentType || null;

      const uploadPromises = files.map(file => {
        const fileType = file.mimetype.startsWith('image/') ? 'IMAGE' : 'DOCUMENT';

        return vendorStorageService.uploadFile({
          vendorId,
          file: file.buffer,
          fileName: file.originalname,
          contentType: file.mimetype,
          fileType,
          productId: req.body.productId,
          variantId: req.body.variantId,
          folderId,      
          documentType,   
        });
      });

      const uploadedFiles = await Promise.all(uploadPromises);

      res.json({
        success: true,
        files: uploadedFiles.map(file => ({
          id: file.id,
          fileName: file.fileName,
          url: file.r2Url,
          path: file.r2Url, 
          fileSize: file.fileSize, 
          mimeType: file.mimeType,
          folderId: file.folderId,
        })),
        totalFiles: uploadedFiles.length,
        totalSize,
      });
    } catch (error: any) {
      console.error('Multiple files upload error:', error);
      const status = error.message.includes('quota')
        ? 403
        : error.message.includes('folder not found')
        ? 404
        : 500;
      res.status(status).json({
        success: false,
        message: error.message || "Files upload failed",
      });
    }
  }

  // Delete file
  //
  // The old implementation removed the R2 object unconditionally and then
  // reported "File deleted successfully" even when the object was still used by
  // a decoration component. It now goes through the lifecycle service, which
  // refuses to remove a still-referenced object and reports the real outcome.
  async deleteFile(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      const { fileId } = req.params;

      if (!vendorId || !fileId) {
        return res.status(400).json({
          success: false,
          message: "Missing required parameters"
        });
      }

      const file = await prisma.storageFile.findFirst({
        where: { id: fileId, vendorId },
        select: { fileKey: true, deletionStatus: true },
      });

      if (!file) {
        // Same response for "never existed" and "someone else's" — no leak.
        return res.status(404).json({
          success: false,
          message: "File not found or already deleted"
        });
      }

      const result = await deleteImage(vendorId, file.fileKey, { source: "vendor-storage.deleteFile" });

      // 409 for "still in use" (the object is intentionally kept), 202 for
      // "queued for retry" — never a bare 200 with a misleading message.
      const status =
        result.outcome === "retained" ? 409 :
        result.outcome === "deferred" ? 202 : 200;

      return res.status(status).json({
        success: result.outcome === "deleted" || result.outcome === "already_deleted",
        outcome: result.outcome,
        objectDeleted: result.objectDeleted,
        message: result.message,
        references: result.references,
        cleanupJobId: result.cleanupJobId,
      });
    } catch (error: any) {
      return lifecycleError(res, error, "File deletion failed");
    }
  }

  /**
   * POST /vendor-storage/images/claim
   * body: { url | key, decorationId?, componentId? }
   *
   * Binds an uploaded object to the vendor's store editor. Only claimed
   * objects are deletable, so a client cannot delete a key it merely guessed.
   */
  async claimImage(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "Vendor ID not found" });
      }
      const reference = req.body?.key ?? req.body?.url;
      const { decorationId, componentId } = req.body ?? {};
      if (decorationId && componentId) {
        await assertComponentOwnership(prisma, vendorId, String(decorationId), String(componentId));
      }
      const result = await claimImage(vendorId, reference);
      return res.json({ success: true, ...result });
    } catch (error: any) {
      return lifecycleError(res, error, "Could not register image");
    }
  }

  /**
   * POST /vendor-storage/images/delete
   * body: { url | key, decorationId?, componentId? }
   *
   * Removes the image only when no component / store / product / record still
   * references it. The editor must persist the config change FIRST.
   */
  async deleteImage(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "Vendor ID not found" });
      }
      const reference = req.body?.key ?? req.body?.url;
      const { decorationId, componentId } = req.body ?? {};

      if (decorationId && componentId) {
        await assertComponentOwnership(prisma, vendorId, String(decorationId), String(componentId));
      }

      const result = await deleteImage(vendorId, reference, {
        componentId: componentId ? String(componentId) : null,
        source: "vendor-storage.deleteImage",
      });

      const status =
        result.outcome === "rejected" ? 400 :
        result.outcome === "retained" ? 409 :
        result.outcome === "deferred" ? 202 : 200;

      return res.status(status).json({
        success: result.outcome === "deleted" || result.outcome === "already_deleted",
        outcome: result.outcome,
        objectDeleted: result.objectDeleted,
        safeToRemoveReference: result.safeToRemoveReference,
        message: result.message,
        references: result.references,
        cleanupJobId: result.cleanupJobId,
      });
    } catch (error: any) {
      return lifecycleError(res, error, "Image deletion failed");
    }
  }

  /** GET /vendor-storage/images/cleanup — open (unconfirmed) deletions for this vendor. */
  async listCleanupJobs(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) return res.status(400).json({ success: false, message: "Vendor ID not found" });
      const jobs = await listOpenCleanupJobs(vendorId);
      return res.json({ success: true, jobs, total: jobs.length });
    } catch (error: any) {
      return lifecycleError(res, error, "Could not load cleanup jobs");
    }
  }

  /**
   * POST /vendor-storage/admin/cleanup-sweep — retry pending deletions.
   * Admin-only route. Idempotent; safe to run on demand.
   */
  async runCleanupSweep(req: Request, res: Response) {
    try {
      const limit = Math.min(Number(req.body?.limit) || 100, 500);
      const result = await runCleanupSweep({ limit });
      return res.json({ success: true, ...result });
    } catch (error: any) {
      return lifecycleError(res, error, "Cleanup sweep failed");
    }
  }

// controllers/vendor-storage.controller.ts (add this method)
async getProductImagesFromR2(req: Request, res: Response) {
  try {
    const vendorId = req.user?.vendorId?.toString();
    if (!vendorId) {
      return res.status(400).json({ success: false, message: "Vendor ID not found" });
    }

    const objects = await listVendorProductImagesFromR2(vendorId);

    res.json({
      success: true,
      files: objects.map((o) => ({
        key: o.key,
        url: o.url,
        size: o.size,
        lastModified: o.lastModified,
      })),
      total: objects.length,
    });
  } catch (error: any) {
    console.error("List R2 product images error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to list product images",
    });
  }
}
  // Get storage stats
  async getStorageStats(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found",
        });
      }

      const stats = await vendorStorageService.getStorageStats(vendorId);
      if (!stats) {
        return res.status(404).json({
          success: false,
          message: "Storage stats not found",
        });
      }

      const usedBytes = parseFloat(stats.usedBytes);
      const totalBytes = parseFloat(stats.totalBytes);
      const usedGB = parseFloat(stats.usedGB);
      const totalGB = parseFloat(stats.totalGB);
      const remainingGB = parseFloat(stats.remainingGB);
      const usagePercent = parseFloat(stats.usagePercent);
      const remainingBytes = totalBytes - usedBytes;

      return res.json({
        success: true,
        stats: {
          usedBytes,
          totalBytes,
          remainingBytes,

          usedGB,
          totalGB,
          remainingGB,

          usedSize: stats.usedSize,
          usedUnit: stats.usedUnit,
          usedMB: parseFloat(stats.usedMB),

          freeQuotaGB: stats.freeQuotaGB,
          paidQuotaGB: stats.paidQuotaGB,

          usagePercent,

          totalFiles: stats.totalFiles,
          imageFiles: stats.imageFiles,
          documentFiles: stats.documentFiles,
        },
      });
    } catch (error: any) {
      console.error("Get storage stats error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch storage stats",
      });
    }
  }

  // Check quota
  async checkQuota(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      const { requiredSpace } = req.body;

      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found"
        });
      }

      if (!requiredSpace || requiredSpace <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid required space value"
        });
      }

      const quotaCheck = await vendorStorageService.checkQuota(
        vendorId,
        requiredSpace
      );

      res.json({
        success: true,
        available: quotaCheck.allowed,
        currentUsage: quotaCheck.currentUsage.toString(),
        totalQuota: quotaCheck.totalQuota.toString(),
        availableSpace: (Number(quotaCheck.totalQuota) - Number(quotaCheck.currentUsage)).toString(),
        requiredSpace,
        reason: quotaCheck.reason,
      });
    } catch (error: any) {
      console.error('Check quota error:', error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to check quota",
      });
    }
  }

  // Purchase additional storage
  async purchaseStorage(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      const { additionalGB } = req.body;

      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found"
        });
      }

      if (!additionalGB || additionalGB <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid storage amount"
        });
      }

      const result = await vendorStorageService.purchaseStorage(
        vendorId,
        additionalGB
      );

      res.json({
        success: true,
        message: `Successfully purchased ${additionalGB}GB of additional storage`,
        ...result,
      });
    } catch (error: any) {
      console.error('Purchase storage error:', error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to purchase storage",
      });
    }
  }

  // Get vendor files
  async getVendorFiles(req: Request, res: Response) {
  try {
    const vendorId = req.user?.vendorId?.toString();
    if (!vendorId) {
      return res.status(400).json({ success: false, message: "Vendor ID not found" });
    }

    const {
      category,
      page = 1,
      limit = 20,
      fileType,
      folderId,
      excludeProductFiles, // NEW
    } = req.query;

    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {
      vendorId,
      isActive: true,
    };

    if (fileType) {
      where.fileType = fileType;
    }

    if (folderId === "root") {
      where.folderId = null;
      if (excludeProductFiles === "true") {
        where.productId = null;
        where.variantId = null;
      }
    } else if (folderId) {
      where.folderId = folderId as string;
    }

    const [files, total] = await Promise.all([
      prisma.storageFile.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fileName: true,
          fileKey: true,
          fileSize: true,
          mimeType: true,
          fileType: true,
          r2Url: true,
          productId: true,
          variantId: true,
          folderId: true,
          documentType: true,
          createdAt: true,
        },
      }),
      prisma.storageFile.count({ where }),
    ]);

    const serializedFiles = files.map(file => ({
      ...file,
      id: file.id.toString(),
      fileSize: file.fileSize.toString(),
      productId: file.productId?.toString(),
      variantId: file.variantId?.toString(),
    }));

    res.json({
      success: true,
      files: serializedFiles,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error: any) {
    console.error('Get vendor files error:', error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch files",
    });
  }
}

  // Calculate monthly charges (Admin only)
  async calculateMonthlyCharges(req: Request, res: Response) {
    try {
      const { vendorIds, calculationDate } = req.body;

      const billingPeriod = calculationDate ||
        new Date().toISOString().slice(0, 7);

      let vendors: string[] = vendorIds;

      if (!vendors || vendors.length === 0) {
        const allVendors = await prisma.vendor.findMany({
          select: { id: true },
        });
        vendors = allVendors.map(v => v.id);
      }

      const charges = await Promise.all(
        vendors.map(vendorId =>
          vendorStorageService.calculateMonthlyCharges(vendorId, billingPeriod)
        )
      );

      const validCharges = charges.filter(c => c !== null);

      res.json({
        success: true,
        billingPeriod,
        totalVendors: vendors.length,
        chargedVendors: validCharges.length,
        charges: validCharges,
        totalCharge: validCharges.reduce((sum, c) => sum + c!.totalCharge, 0),
      });
    } catch (error: any) {
      console.error('Calculate monthly charges error:', error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to calculate charges",
      });
    }
  }

  // ── storage plan purchases (gateway-verified) ────────────────────────────

  /** GET /plans — sellable storage plans + the vendor's quota/purchase state. */
  async getStoragePlans(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "Vendor ID not found" });
      }
      const data = await storagePurchaseService.storageOverview(vendorId);
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(error?.status ?? 500).json({ success: false, message: error?.message || "Failed to load storage plans" });
    }
  }

  /** POST /checkout — start a gateway payment for a storage plan. */
  async storageCheckout(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "Vendor ID not found" });
      }
      const data = await storagePurchaseService.startStorageCheckout(
        vendorId,
        { rawId: String((req.user as any)?.rawId ?? (req.user as any)?.id ?? "") },
        { planKey: req.body?.planKey },
      );
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(error?.status ?? 500).json({ success: false, message: error?.message || "Failed to start storage checkout" });
    }
  }

  /** POST /sync-payments — re-verify the vendor's unfinished purchases. */
  async syncStoragePayments(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId?.toString();
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "Vendor ID not found" });
      }
      const data = await storagePurchaseService.syncPendingPurchases(vendorId);
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(error?.status ?? 500).json({ success: false, message: error?.message || "Failed to sync storage payments" });
    }
  }
}

export const vendorStorageController = new VendorStorageController();