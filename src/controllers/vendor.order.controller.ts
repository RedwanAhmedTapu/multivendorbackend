// controllers/vendor.order.controller.ts
import type { Request, Response } from "express";
import { VendorOrderService, VendorOrderStatusConflictError, CodReviewRequiredError } from "../services/vendor.order.service.ts";
import { vendorOrderAcceptanceService } from "../modules/vendor-order-acceptance/service.ts";
import type { OrderStatus, FulfillmentStatus } from "@prisma/client";

/**
 * Vendor Order Controller
 * All handlers require req.user.vendorId — enforced at route level via authorizeRoles("VENDOR")
 */
export const VendorOrderController = {
  // =====================================================
  // LISTING & DETAILS
  // =====================================================

  /**
   * Get all vendor orders with optional filters
   * GET /api/vendor-orders
   */
  async getAll(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;

      if (limit < 1 || limit > 50) {
        return res.status(400).json({
          success: false,
          message: "Limit must be between 1 and 50",
        });
      }

      const result = await VendorOrderService.getAll(vendorId, {
        page,
        limit,
        status: req.query.status as OrderStatus | undefined,
        fulfillmentStatus: req.query.fulfillmentStatus as
          | FulfillmentStatus
          | undefined,
        search: req.query.search as string | undefined,
        fromDate: req.query.fromDate as string | undefined,
        toDate: req.query.toDate as string | undefined,
        acceptanceStatus: req.query.acceptanceStatus as string | undefined,
        sortBy: req.query.sortBy === "subtotal" ? "subtotal" : req.query.sortBy === "createdAt" ? "createdAt" : undefined,
        sortOrder: req.query.sortOrder === "asc" ? "asc" : "desc",
      });

      return res.json({
        success: true,
        data: result.vendorOrders,
        pagination: result.pagination,
        count: result.vendorOrders.length,
      });
    } catch (error: any) {
      console.error("VendorOrderController.getAll error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch orders",
      });
    }
  },

  /**
   * Get a specific vendor order
   * GET /api/vendor-orders/:vendorOrderId
   */
  async getById(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const vendorOrder = await VendorOrderService.getById(
        vendorOrderId,
        vendorId,
      );

      if (!vendorOrder) {
        return res.status(404).json({
          success: false,
          message: "Vendor order not found",
        });
      }

      return res.json({ success: true, data: vendorOrder });
    } catch (error: any) {
      console.error("VendorOrderController.getById error:", error);
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch order",
      });
    }
  },

  /**
   * Get items for a vendor order
   * GET /api/vendor-orders/:vendorOrderId/items
   */
  async getOrderItems(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const items = await VendorOrderService.getOrderItems(
        vendorOrderId,
        vendorId,
      );

      return res.json({
        success: true,
        data: items,
        count: items.length,
      });
    } catch (error: any) {
      console.error("VendorOrderController.getOrderItems error:", error);
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch order items",
      });
    }
  },

  // =====================================================
  // STATISTICS & REVENUE
  // =====================================================

  /**
   * Get vendor order statistics
   * GET /api/vendor-orders/statistics
   */
  async getStatistics(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const stats = await VendorOrderService.getStatistics(vendorId);
      return res.json({ success: true, data: stats });
    } catch (error: any) {
      console.error("VendorOrderController.getStatistics error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch statistics",
      });
    }
  },

  /**
   * Get revenue breakdown by period
   * GET /api/vendor-orders/revenue?period=monthly
   */
  async getRevenue(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const period = req.query.period as string;
      const validPeriods = ["daily", "weekly", "monthly"];

      if (!period || !validPeriods.includes(period)) {
        return res.status(400).json({
          success: false,
          message: `period must be one of: ${validPeriods.join(", ")}`,
        });
      }

      const data = await VendorOrderService.getRevenue(
        vendorId,
        period as "daily" | "weekly" | "monthly",
      );

      return res.json({ success: true, data });
    } catch (error: any) {
      console.error("VendorOrderController.getRevenue error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch revenue data",
      });
    }
  },

  // =====================================================
  // STATUS MANAGEMENT
  // =====================================================

  /**
   * Update vendor order status (PROCESSING or PACKAGING only)
   * PATCH /api/vendor-orders/:vendorOrderId/status
   * Body: { status: "PROCESSING" | "PACKAGING" }
   */
  async updateStatus(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const { status } = req.body;

      const allowedStatuses = ["PROCESSING", "PACKAGING"];
      if (!status || !allowedStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message: `status must be one of: ${allowedStatuses.join(", ")}`,
        });
      }

      const updated = await VendorOrderService.updateStatus(
        vendorOrderId,
        vendorId,
        status as "PROCESSING" | "PACKAGING",
      );

      return res.json({
        success: true,
        data: updated,
        message: `Order status updated to ${status}`,
      });
    } catch (error: any) {
      console.error("VendorOrderController.updateStatus error:", error);
      // Phase 4 (M-a): the order changed (e.g. was cancelled) meanwhile — nothing was written.
      if (error instanceof VendorOrderStatusConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to update order status",
      });
    }
  },

  /**
   * Mark order for delivery — triggers CourierOrder creation + shipping label
   * PATCH /api/vendor-orders/:vendorOrderId/mark-for-delivery
   */
  async markForDelivery(req: Request, res: Response) {
  try {
    const vendorId = req.user?.vendorId;
    if (!vendorId) {
      return res.status(400).json({ success: false, message: "Vendor ID not found in token" });
    }

    const { vendorOrderId } = req.params;
    const { specialInstruction } = req.body; // warehouseId বাদ — service নিজেই allocation থেকে বের করে

    const result = await VendorOrderService.markForDelivery(
      vendorOrderId,
      vendorId,
      specialInstruction,
    );

    return res.json({
      success: true,
      data: result,
      message:
        "Courier pickup requested for all applicable warehouse(s). Please print the shipping label(s) and hand over the package(s) to the courier rider.",
    });
  } catch (error: any) {
    console.error("VendorOrderController.markForDelivery error:", error);
    if (error.message === "Unauthorized") {
      return res.status(403).json({ success: false, message: "Access denied" });
    }
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to mark order for delivery",
    });
  }
},

  /**
   * Confirm a COD order (vendor verifies customer by phone)
   * PATCH /api/vendor-orders/:vendorOrderId/confirm-cod
   * Body: { confirmedByName: string, note?: string }
   */
  async confirmCodOrder(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const { confirmedByName, note } = req.body;

      if (
        !confirmedByName ||
        typeof confirmedByName !== "string" ||
        confirmedByName.trim().length === 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "confirmedByName is required — enter the name of the staff member who verified the customer",
        });
      }

      const result = await VendorOrderService.confirmCodOrder(
        vendorOrderId,
        vendorId,
        confirmedByName.trim(),
        note,
      );

      return res.json({
        success: true,
        data: result,
        message: "COD order confirmed successfully",
      });
    } catch (error: any) {
      console.error("VendorOrderController.confirmCodOrder error:", error);
      // High-risk COD order: reserved for FinixMart's fraud review — nothing was written.
      if (error instanceof CodReviewRequiredError) {
        return res.status(403).json({ success: false, code: error.code, message: error.message });
      }
      // Phase 4 (M-a): the order changed (e.g. was cancelled) meanwhile — nothing was written.
      if (error instanceof VendorOrderStatusConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to confirm COD order",
      });
    }
  },

  // =====================================================
  // SHIPPING & COURIER
  // =====================================================

  /**
   * Get shipping label data for a vendor order
   * GET /api/vendor-orders/:vendorOrderId/shipping-label
   */
  async getShippingLabel(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const labelData = await VendorOrderService.getShippingLabel(
        vendorOrderId,
        vendorId,
      );

      return res.json({ success: true, data: labelData });
    } catch (error: any) {
      console.error("VendorOrderController.getShippingLabel error:", error);
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      if (error.message.includes("not yet available")) {
        return res.status(422).json({
          success: false,
          message: error.message,
        });
      }
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch shipping label",
      });
    }
  },

  /**
   * Get courier tracking history for a vendor order
   * GET /api/vendor-orders/:vendorOrderId/tracking
   */
  async getTracking(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) {
        return res.status(400).json({
          success: false,
          message: "Vendor ID not found in token",
        });
      }

      const { vendorOrderId } = req.params;
      const tracking = await VendorOrderService.getTracking(
        vendorOrderId,
        vendorId,
      );

      return res.json({ success: true, data: tracking });
    } catch (error: any) {
      console.error("VendorOrderController.getTracking error:", error);
      if (error.message === "Unauthorized") {
        return res
          .status(403)
          .json({ success: false, message: "Access denied" });
      }
      if (error.message.includes("No courier assigned")) {
        return res.status(422).json({ success: false, message: error.message });
      }
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch tracking info",
      });
    }
  },
  // PATCH /api/vendor-orders/:vendorOrderId/confirm-return-receipt
async confirmReturnReceipt(req: Request, res: Response) {
  try {
    const vendorId = req.user?.vendorId;
    if (!vendorId) return res.status(400).json({ success: false, message: "Vendor ID not found in token" });
    const { vendorOrderId } = req.params;
    const { sellable, note } = req.body;
    if (typeof sellable !== "boolean") {
      return res.status(400).json({ success: false, message: "sellable (boolean) is required" });
    }
    const result = await VendorOrderService.confirmReturnReceipt(vendorOrderId, vendorId, sellable, note);
    return res.json({ success: true, data: result, message: "Return receipt confirmed" });
  } catch (error: any) {
    if (error.message === "Unauthorized") return res.status(403).json({ success: false, message: "Access denied" });
    return res.status(400).json({ success: false, message: error.message || "Failed to confirm return receipt" });
  }
},

  /**
   * Vendor requests cancellation of THEIR vendor order (out of stock etc.).
   * POST /api/vendor-orders/:vendorOrderId/cancel-request
   * Body: { reason: string }
   * Nothing is cancelled here — an admin approves/rejects it; approval runs
   * the guarded per-vendor-order cancellation (stock release + recalc).
   */
  async requestCancellation(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) return res.status(400).json({ success: false, message: "Vendor ID not found in token" });
      const { vendorOrderId } = req.params;
      const requesterId = (req.user as any)?.rawId ?? (req.user as any)?.id;
      const result = await VendorOrderService.requestCancellation(
        vendorOrderId,
        vendorId,
        requesterId,
        String(req.body?.reason ?? ""),
      );
      return res.json({ success: true, data: result, message: "Cancellation request submitted for review" });
    } catch (error: any) {
      if (error.message === "Unauthorized") return res.status(403).json({ success: false, message: "Access denied" });
      if (error.message === "Vendor order not found") return res.status(404).json({ success: false, message: error.message });
      return res.status(400).json({ success: false, message: error.message || "Failed to submit cancellation request" });
    }
  },

  // =====================================================
  // ORDER ACCEPTANCE (P1-1)
  // =====================================================

  /**
   * Vendor accepts a CONFIRMED leg awaiting acceptance — guarded
   * CONFIRMED→PROCESSING while acceptanceStatus='PENDING'.
   * POST /api/vendor-orders/:vendorOrderId/accept
   */
  async acceptOrder(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) return res.status(400).json({ success: false, message: "Vendor ID not found in token" });
      const { vendorOrderId } = req.params;
      const updated = await vendorOrderAcceptanceService.accept(vendorOrderId, vendorId);
      return res.json({ success: true, data: updated, message: "Order accepted and moved to processing" });
    } catch (error: any) {
      if (error?.code === "ACCEPTANCE_NOT_PENDING") {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      if (error.message === "Unauthorized") return res.status(403).json({ success: false, message: "Access denied" });
      if (error.message === "Vendor order not found") return res.status(404).json({ success: false, message: error.message });
      console.error("VendorOrderController.acceptOrder error:", error);
      return res.status(400).json({ success: false, message: error.message || "Failed to accept order" });
    }
  },

  /**
   * Vendor rejects a CONFIRMED leg awaiting acceptance with a mandatory
   * reason. Flags the leg for admin review — no cancellation, stock, or
   * payment side effects.
   * POST /api/vendor-orders/:vendorOrderId/reject
   * Body: { reason: string }
   */
  async rejectOrder(req: Request, res: Response) {
    try {
      const vendorId = req.user?.vendorId;
      if (!vendorId) return res.status(400).json({ success: false, message: "Vendor ID not found in token" });
      const requesterId = (req.user as any)?.rawId ?? (req.user as any)?.id;
      const { vendorOrderId } = req.params;
      const result = await vendorOrderAcceptanceService.reject(
        vendorOrderId,
        vendorId,
        requesterId,
        String(req.body?.reason ?? ""),
      );
      return res.json({ success: true, data: result, message: "Rejection recorded — awaiting admin review" });
    } catch (error: any) {
      if (error?.code === "ACCEPTANCE_NOT_PENDING") {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      if (error.message === "Unauthorized") return res.status(403).json({ success: false, message: "Access denied" });
      if (error.message === "Vendor order not found") return res.status(404).json({ success: false, message: error.message });
      return res.status(400).json({ success: false, message: error.message || "Failed to reject order" });
    }
  },

  async getCommissionSummary(req: Request, res: Response) {
    try {
      const { vendorOrderId } = req.params;
      const vendorId = (req as any).user?.vendorId;
      if (!vendorId) return res.status(403).json({ success: false, message: "Unauthorized" });
      const data = await VendorOrderService.getCommissionSummary(vendorOrderId, vendorId);
      if (!data) return res.status(404).json({ success: false, message: "Order not found" });
      return res.json({ success: true, data });
    } catch (e: any) {
      if (e.message === "Unauthorized") return res.status(403).json({ success: false, message: "Unauthorized" });
      return res.status(500).json({ success: false, message: e.message });
    }
  },
};
