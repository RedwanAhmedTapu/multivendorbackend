// src/modules/vendor-performance/performance.controller.ts
//
// Phase 2 read endpoints + Phase 3.5 admin write surface. The vendor id always
// comes from the session (requireVendorPermission puts it on req.user.vendorId);
// no request field can select another vendor.

import type { Response } from "express";
import type { AuthRequest } from "../../middlewares/auth.middleware.ts";
import { vendorPerformanceReadService } from "./performance.read.service.ts";
import {
  vendorPerformanceAdminService,
  type AdminActor,
} from "./performance.admin.service.ts";
import { vendorPerformanceDetailService } from "./performance.detail.service.ts";
import { vendorPerformanceVisibleToVendors } from "./performance.config.ts";

const actorOf = (req: AuthRequest): AdminActor => ({
  userId: req.user?.rawId ?? null,
  ipAddress: req.ip ?? null,
  userAgent: typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : null,
});

const fail = (res: Response, error: any, fallback: string) => {
  const status = error?.statusCode ?? 500;
  if (status >= 500) console.error(fallback, error);
  return res.status(status).json({
    success: false,
    message: error?.message ?? fallback,
    ...(Array.isArray(error?.errors) ? { errors: error.errors } : {}),
  });
};

const parseBool = (value: unknown): boolean | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  return /^(1|true|yes)$/i.test(String(value));
};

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
      return fail(res, error, "Failed to load vendor performance");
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
        sort: typeof req.query.sort === "string" ? req.query.sort : undefined,
      });
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load vendor performance snapshots");
    }
  },

  async distribution(_req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceReadService.getDistribution();
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load score distribution");
    }
  },

  /** POST /admin/vendor-performance/run?vendorId=…&dryRun=true */
  async runSnapshot(req: AuthRequest, res: Response) {
    try {
      const vendorId = typeof req.query.vendorId === "string" ? req.query.vendorId.trim() : "";
      if (!vendorId) {
        return res.status(400).json({ success: false, message: "vendorId is required" });
      }
      const dryRun = parseBool(req.query.dryRun) !== false; // dry run is the safe default
      const data = await vendorPerformanceAdminService.runSnapshot(vendorId, dryRun);
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to run vendor performance snapshot");
    }
  },

  async expiryMissing(req: AuthRequest, res: Response) {
    try {
      const page = Number.parseInt(String(req.query.page ?? "1"), 10);
      const limit = Number.parseInt(String(req.query.limit ?? "20"), 10);
      const data = await vendorPerformanceAdminService.listExpiryMissing({
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 20,
      });
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load documents missing an expiry date");
    }
  },

  /** PATCH /admin/vendor-performance/documents/:documentId/expiry */
  async setDocumentExpiry(req: AuthRequest, res: Response) {
    try {
      const { documentId } = req.params;
      const data = await vendorPerformanceAdminService.setDocumentExpiry(
        documentId,
        req.body?.expiresAt,
        actorOf(req),
      );
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to set document expiry");
    }
  },

  async getConfig(_req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceAdminService.getActiveConfig();
      return res.json({
        success: true,
        ...data,
        shadowMode: { visibleToVendors: vendorPerformanceVisibleToVendors() },
      });
    } catch (error: any) {
      return fail(res, error, "Failed to load score config");
    }
  },

  async getConfigHistory(_req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceAdminService.listConfigHistory();
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load score config history");
    }
  },

  /** POST /admin/vendor-performance/run-all — recalculates every vendor. */
  async runAllSnapshots(_req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceAdminService.runAllSnapshots();
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to run vendor performance snapshots");
    }
  },

  /** GET /admin/vendor-performance/kyc-queue */
  async kycQueue(req: AuthRequest, res: Response) {
    try {
      const page = Number.parseInt(String(req.query.page ?? "1"), 10);
      const limit = Number.parseInt(String(req.query.limit ?? "20"), 10);
      const data = await vendorPerformanceAdminService.listKycQueue({
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 20,
        state: typeof req.query.state === "string" ? req.query.state : undefined,
      });
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load the KYC queue");
    }
  },

  async vendorHistory(req: AuthRequest, res: Response) {
    try {
      const { vendorId } = req.params;
      const days = Number.parseInt(String(req.query.days ?? "24"), 10);
      const data = await vendorPerformanceDetailService.getHistory(
        vendorId,
        Number.isFinite(days) ? days : 24,
      );
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load vendor score history");
    }
  },

  async vendorCatalog(req: AuthRequest, res: Response) {
    try {
      const { vendorId } = req.params;
      const limit = Number.parseInt(String(req.query.limit ?? "50"), 10);
      const data = await vendorPerformanceDetailService.getCatalog(
        vendorId,
        Number.isFinite(limit) ? limit : 50,
      );
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load vendor catalog");
    }
  },

  async vendorKyc(req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceDetailService.getKyc(req.params.vendorId);
      return res.json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to load vendor KYC documents");
    }
  },

  /** POST /admin/vendor-performance/config — body: { config, note? } */
  async publishConfig(req: AuthRequest, res: Response) {
    try {
      const data = await vendorPerformanceAdminService.publishConfig(
        { config: req.body?.config, note: req.body?.note ?? null },
        actorOf(req),
      );
      return res.status(201).json({ success: true, ...data });
    } catch (error: any) {
      return fail(res, error, "Failed to publish score config");
    }
  },
};
