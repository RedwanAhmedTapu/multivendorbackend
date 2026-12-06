import type { Response } from "express";
import type { AuthRequest } from "../middlewares/auth.middleware.ts";
import { CommissionConfigError } from "../modules/commission/commission-rate.service.ts";
import {
  applyBulkCommission,
  applyExcel,
  getBadgeRateCheck,
  getCategoryRates,
  getCommissionOverview,
  getCommissionSettings,
  getExcelTemplate,
  getRateCheck,
  getVendorCommissionDetail,
  getVendorRateCheck,
  listRateHistory,
  listVendorsWithRates,
  previewBulkCommission,
  previewExcel,
  removeVendorAdjustment,
  removeVendorCommission,
  setCategoryRate,
  setVendorCommission,
  updateCommissionSetting,
} from "../modules/commission/commission.service.ts";
import {
  assignBadge,
  badgeEligibilityPreview,
  createBadge,
  listBadges,
  recalculateBadge,
  removeBadgeCategoryOverride,
  setBadgeCategoryOverride,
  setBadgeAssignmentExpiry,
  setBadgeRule,
  unassignBadge,
  updateBadge,
} from "../modules/commission/badge.service.ts";

function fail(res: Response, error: unknown) {
  if (error instanceof CommissionConfigError) {
    res.status(error.status).json({ success: false, message: error.message });
    return;
  }
  console.error("[commission]", error);
  res.status(500).json({ success: false, message: (error as Error)?.message || "Commission operation failed" });
}

export class CommissionController {
  /* ── overview ── */
  overview = async (_req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getCommissionOverview() });
    } catch (error) {
      fail(res, error);
    }
  };

  /* ── global settings + category rates ── */
  getSettings = async (_req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getCommissionSettings() });
    } catch (error) {
      fail(res, error);
    }
  };

  updateSetting = async (req: AuthRequest, res: Response) => {
    try {
      const key = req.body?.key === "vat" ? "vat" : "default";
      res.json({
        success: true,
        data: await updateCommissionSetting({ key, value: req.body?.value }, req.user?.rawId),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  getCategories = async (_req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getCategoryRates() });
    } catch (error) {
      fail(res, error);
    }
  };

  setCategory = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await setCategoryRate(req.params.categoryId, req.body?.rate, req.user?.rawId, req.body?.note),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  /* ── vendor rates ── */
  listVendors = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await listVendorsWithRates({
          search: typeof req.query.search === "string" ? req.query.search : undefined,
          status: typeof req.query.status === "string" ? req.query.status : undefined,
          page: Number(req.query.page) || 1,
          limit: Number(req.query.limit) || 25,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  getVendor = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getVendorCommissionDetail(req.params.vendorId) });
    } catch (error) {
      fail(res, error);
    }
  };

  setVendor = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await setVendorCommission({
          vendorId: req.params.vendorId,
          categoryId: req.body?.categoryId ?? null,
          rate: req.body?.rate,
          mode: req.body?.mode,
          value: req.body?.value,
          note: req.body?.note ?? null,
          actorId: req.user?.rawId,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  deleteVendorRate = async (req: AuthRequest, res: Response) => {
    try {
      const categoryId = typeof req.query.categoryId === "string" && req.query.categoryId ? req.query.categoryId : null;
      res.json({ success: true, data: await removeVendorCommission(req.params.vendorId, categoryId, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  deleteVendorAdjustment = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await removeVendorAdjustment(req.params.vendorId, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  bulkPreview = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await previewBulkCommission(req.body) });
    } catch (error) {
      fail(res, error);
    }
  };

  bulkApply = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await applyBulkCommission(req.body, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  history = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await listRateHistory({
          scope: typeof req.query.scope === "string" ? req.query.scope : undefined,
          categoryId: typeof req.query.categoryId === "string" ? req.query.categoryId : undefined,
          vendorId: typeof req.query.vendorId === "string" ? req.query.vendorId : undefined,
          badgeId: typeof req.query.badgeId === "string" ? req.query.badgeId : undefined,
          source: typeof req.query.source === "string" ? req.query.source : undefined,
          from: typeof req.query.from === "string" ? req.query.from : undefined,
          to: typeof req.query.to === "string" ? req.query.to : undefined,
          page: Number(req.query.page) || 1,
          limit: Number(req.query.limit) || 25,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  /* ── excel ── */
  excelTemplate = async (_req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getExcelTemplate() });
    } catch (error) {
      fail(res, error);
    }
  };

  excelPreview = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await previewExcel(req.body) });
    } catch (error) {
      fail(res, error);
    }
  };

  excelApply = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await applyExcel(req.body, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  /* ── rate checker ── */
  rateCheck = async (req: AuthRequest, res: Response) => {
    try {
      const vendorId = typeof req.query.vendorId === "string" ? req.query.vendorId : "";
      if (!vendorId) throw new CommissionConfigError("vendorId is required");
      const categoryId = typeof req.query.categoryId === "string" && req.query.categoryId ? req.query.categoryId : null;
      res.json({ success: true, data: await getRateCheck(vendorId, categoryId) });
    } catch (error) {
      fail(res, error);
    }
  };

  /** Every leaf category for one vendor with its winning/losing rule chain. */
  rateCheckVendor = async (req: AuthRequest, res: Response) => {
    try {
      const vendorId = String(req.params.vendorId ?? "");
      if (!vendorId) throw new CommissionConfigError("vendorId is required");
      const search = typeof req.query.search === "string" ? req.query.search.slice(0, 120) : undefined;
      const onlyDifferent = req.query.onlyDifferent === "true" || req.query.onlyDifferent === "1";
      const rule = typeof req.query.rule === "string" && req.query.rule ? req.query.rule : undefined;
      const change = typeof req.query.change === "string" && req.query.change ? req.query.change : undefined;
      const page = Math.floor(Number(req.query.page));
      const limit = Math.floor(Number(req.query.limit));
      res.json({
        success: true,
        data: await getVendorRateCheck(vendorId, {
          search,
          onlyDifferent,
          rule,
          change,
          page: Number.isFinite(page) && page > 0 ? page : 1,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 25,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  /** Every leaf category for one badge (excluding vendor-specific overrides). */
  rateCheckBadge = async (req: AuthRequest, res: Response) => {
    try {
      const badgeId = String(req.params.badgeId ?? "");
      if (!badgeId) throw new CommissionConfigError("badgeId is required");
      const search = typeof req.query.search === "string" ? req.query.search.slice(0, 120) : undefined;
      const onlyDifferent = req.query.onlyDifferent === "true" || req.query.onlyDifferent === "1";
      const rule = typeof req.query.rule === "string" && req.query.rule ? req.query.rule : undefined;
      const change = typeof req.query.change === "string" && req.query.change ? req.query.change : undefined;
      const page =
        req.query.page !== undefined && req.query.page !== "" ? Number(req.query.page) : undefined;
      const limit =
        req.query.limit !== undefined && req.query.limit !== "" ? Number(req.query.limit) : undefined;
      res.json({
        success: true,
        data: await getBadgeRateCheck(badgeId, {
          search,
          onlyDifferent,
          rule,
          change,
          page,
          limit,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  /* ── badges ── */
  listBadges = async (_req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await listBadges() });
    } catch (error) {
      fail(res, error);
    }
  };

  createBadge = async (req: AuthRequest, res: Response) => {
    try {
      res.status(201).json({ success: true, data: await createBadge(req.body, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  updateBadge = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await updateBadge(req.params.badgeId, req.body, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  setRule = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await setBadgeRule(req.params.badgeId, req.body, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  setOverride = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await setBadgeCategoryOverride(
          req.params.badgeId,
          req.body?.categoryId,
          { discountType: req.body?.discountType, discountValue: req.body?.discountValue },
          req.user?.rawId,
        ),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  deleteOverride = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await removeBadgeCategoryOverride(req.params.badgeId, req.params.categoryId, req.user?.rawId),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  assign = async (req: AuthRequest, res: Response) => {
    try {
      const vendorIds: string[] = Array.isArray(req.body?.vendorIds) ? req.body.vendorIds : [];
      const mode = req.body?.mode === "AUTO" ? "AUTO" : "MANUAL";
      const validTo = req.body?.validTo ? new Date(req.body.validTo) : null;
      if (validTo && Number.isNaN(validTo.getTime())) throw new CommissionConfigError("Invalid expiry date");
      res.json({ success: true, data: await assignBadge(req.params.badgeId, vendorIds, mode, req.user?.rawId, validTo) });
    } catch (error) {
      fail(res, error);
    }
  };

  setAssignmentExpiry = async (req: AuthRequest, res: Response) => {
    try {
      const raw = req.body?.validTo;
      const validTo = raw === null || raw === undefined || raw === "" ? null : raw;
      res.json({
        success: true,
        data: await setBadgeAssignmentExpiry(req.params.badgeId, req.params.vendorId, validTo, req.user?.rawId),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  unassign = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await unassignBadge(req.params.vendorId, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };

  eligibility = async (req: AuthRequest, res: Response) => {
    try {
      res.json({
        success: true,
        data: await badgeEligibilityPreview(req.params.badgeId, {
          page: Number(req.query.page) || 1,
          limit: Number(req.query.limit) || 25,
          search: typeof req.query.search === "string" ? req.query.search : undefined,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  recalculate = async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await recalculateBadge(req.params.badgeId, req.user?.rawId) });
    } catch (error) {
      fail(res, error);
    }
  };
}
