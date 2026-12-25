// controllers/admin.order.controller.ts
import type { Request, Response } from "express";
import { randomUUID } from "crypto";
import { OrderService } from "../services/order.service.ts";
import { AdminOrderService, OrderStatusTransitionError, RefundStateConflictError, type AdminOrderFilters } from "../services/admin.order.service.ts";
import type {
  OrderStatus,
  PaymentStatus,
  FulfillmentStatus,
  RefundType,
  RefundStatus,
} from "@prisma/client";
import { AccountingService } from "../services/accounting.services.ts";
import {
  ADMIN_CANCEL_CATEGORIES,
  normalizeAdminCancelCategory,
} from "../constants/order-cancel.ts";
import { vendorOrderAcceptanceService } from "../modules/vendor-order-acceptance/service.ts";

const accountingService = new AccountingService();

const VALID_ORDER_STATUSES: OrderStatus[] = [
  "PENDING",
  "CONFIRMED",
  "PROCESSING",
  "PACKAGING",
  "SHIPPED",
  "DELIVERED",
  "RETURNED",
  "FAILED_TO_DELIVER",
  "CANCELLED",
  "REFUNDED",
];

const VALID_REFUND_TYPES: RefundType[] = [
  "FULL_REFUND",
  "PARTIAL_REFUND",
  "CHARGEBACK",
  "CUSTOMER_INITIATED",
  "VENDOR_INITIATED",
  "ADMIN_INITIATED",
];

/**
 * Admin Order Controller
 * All handlers require ADMIN or EMPLOYEE role — enforced at route level
 */
export const AdminOrderController = {
  /** PHASE 2 BATCH 1B-1 — reservation TTL job trigger (also cron-callable). */
  async releaseStaleReservations(req: Request, res: Response) {
    try {
      const result = await new OrderService().releaseStalePaymentPendingReservations();
      return res.json({ success: true, data: result });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  },

  // =====================================================
  // LISTING & DETAILS
  // =====================================================

  /**
   * Bulk confirm or cancel orders — per-order guarded processing with
   * per-row results. POST /api/admin-orders/bulk
   * Body: { action: "confirm"|"cancel", orderIds: string[], reason?: string, category?: string }
   */
  async bulkOrderAction(req: Request, res: Response) {
    try {
      const { action, orderIds, reason, category } = req.body ?? {};
      if (action !== "confirm" && action !== "cancel") {
        return res.status(400).json({ success: false, message: 'action must be "confirm" or "cancel"' });
      }
      if (!Array.isArray(orderIds)) {
        return res.status(400).json({ success: false, message: "orderIds must be an array" });
      }
      const adminId = req.user?.rawId ?? req.user?.id;
      const result = await AdminOrderService.bulkOrderAction(
        action,
        orderIds,
        adminId,
        {
          reason: typeof reason === "string" ? reason : undefined,
          category: normalizeAdminCancelCategory(category) ?? undefined,
        },
      );
      return res.json({ success: true, data: result });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message || "Bulk action failed" });
    }
  },

  /**
   * Get all orders (all vendors, all statuses, all filters)
   * GET /api/admin-orders
   */
  async getAll(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;

      if (limit < 1 || limit > 100) {
        return res.status(400).json({
          success: false,
          message: "Limit must be between 1 and 100",
        });
      }

      const result = await AdminOrderService.getAll({
        page,
        limit,
        status: req.query.status as OrderStatus | undefined,
        paymentStatus: req.query.paymentStatus as PaymentStatus | undefined,
        fulfillmentStatus: req.query.fulfillmentStatus as
          | FulfillmentStatus
          | undefined,
        vendorId: req.query.vendorId as string | undefined,
        userId: req.query.userId as string | undefined,
        search: req.query.search as string | undefined,
        fromDate: req.query.fromDate as string | undefined,
        toDate: req.query.toDate as string | undefined,
        riskBand: req.query.riskBand as AdminOrderFilters["riskBand"],
        needsReview: req.query.needsReview === "true" || req.query.needsReview === "1",
        sortBy: req.query.sortBy === "totalAmount" ? "totalAmount" : req.query.sortBy === "createdAt" ? "createdAt" : undefined,
        sortOrder: req.query.sortOrder === "asc" ? "asc" : "desc",
      });

      return res.json({
        success: true,
        data: result.orders,
        pagination: result.pagination,
        count: result.orders.length,
      });
    } catch (error: any) {
      console.error("AdminOrderController.getAll error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch orders",
      });
    }
  },

  /**
   * Get a specific order (full admin detail)
   * GET /api/admin-orders/:id
   */
  async getById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const order = await AdminOrderService.getById(id);

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      return res.json({ success: true, data: order });
    } catch (error: any) {
      console.error("AdminOrderController.getById error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch order",
      });
    }
  },

  /**
   * Add an internal note to an order (admin order-management only — the note
   * is stored on OrderNote and never exposed to customer/vendor payloads).
   * POST /api/admin-orders/:id/notes   Body: { body: string }
   */
  async addNote(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const user = (req as any).user;
      const note = await AdminOrderService.addOrderNote(
        id,
        { id: user?.rawId ?? user?.id, name: user?.name ?? user?.email ?? "Admin" },
        String(req.body?.body ?? ""),
      );
      return res.status(201).json({ success: true, data: note });
    } catch (error: any) {
      const status = /not found/i.test(error?.message ?? "") ? 404 : 400;
      return res.status(status).json({ success: false, message: error.message || "Failed to add note" });
    }
  },

  /**
   * Decide a vendor's cancellation request for one vendor order.
   * POST /api/admin-orders/:id/vendor-orders/:vendorOrderId/cancel-request/:decision
   * decision = approve | reject. Body: { note?: string }
   */
  async decideVendorCancelRequest(req: Request, res: Response) {
    try {
      const { id, vendorOrderId, decision } = req.params;
      if (decision !== "approve" && decision !== "reject") {
        return res.status(400).json({ success: false, message: "decision must be approve or reject" });
      }
      const adminId = req.user?.rawId ?? req.user?.id;
      const result = await AdminOrderService.decideVendorCancelRequest(
        id,
        vendorOrderId,
        adminId,
        decision === "approve",
        typeof req.body?.note === "string" ? req.body.note : undefined,
      );
      return res.json({ success: true, data: result });
    } catch (error: any) {
      if (error instanceof OrderStatusTransitionError) {
        return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      }
      const status = /not found/i.test(error?.message ?? "") ? 404 : 400;
      return res.status(status).json({ success: false, message: error.message || "Failed to decide cancellation request" });
    }
  },

  /**
   * Get orders for a specific vendor
   * GET /api/admin-orders/vendor/:vendorId
   */
  async getByVendorId(req: Request, res: Response) {
    try {
      const { vendorId } = req.params;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as OrderStatus | undefined;

      const result = await AdminOrderService.getByVendorId(vendorId, {
        page,
        limit,
        status,
      });

      return res.json({
        success: true,
        data: result.vendorOrders,
        pagination: result.pagination,
        count: result.vendorOrders.length,
      });
    } catch (error: any) {
      console.error("AdminOrderController.getByVendorId error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch vendor orders",
      });
    }
  },

  // =====================================================
  // STATISTICS & ANALYTICS
  // =====================================================

  /**
   * Get platform-wide order statistics
   * GET /api/admin-orders/statistics
   */
  async getStatistics(req: Request, res: Response) {
    try {
      const stats = await AdminOrderService.getStatistics();
      return res.json({ success: true, data: stats });
    } catch (error: any) {
      console.error("AdminOrderController.getStatistics error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch statistics",
      });
    }
  },

  /**
   * Get revenue analytics by period
   * GET /api/admin-orders/analytics?period=monthly&vendorId=...
   */
  async getAnalytics(req: Request, res: Response) {
    try {
      const period = req.query.period as string;
      const vendorId = req.query.vendorId as string | undefined;

      const validPeriods = ["daily", "weekly", "monthly"];
      if (!period || !validPeriods.includes(period)) {
        return res.status(400).json({
          success: false,
          message: `period is required and must be one of: ${validPeriods.join(", ")}`,
        });
      }

      const data = await AdminOrderService.getAnalytics(
        period as "daily" | "weekly" | "monthly",
        vendorId,
      );

      return res.json({ success: true, data });
    } catch (error: any) {
      console.error("AdminOrderController.getAnalytics error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch analytics",
      });
    }
  },

  // =====================================================
  // FRAUD QUEUE
  // =====================================================

  /**
   * Get orders pending fraud review
   * GET /api/admin-orders/fraud-review
   */
  /**
   * Phase 5: verified payments that couldn't be applied (needs review / refund)
   * GET /api/admin-orders/payment-reconciliation?page=1
   */
  async getUnappliedPayments(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const result = await AdminOrderService.getUnappliedPayments({ page, limit });
      return res.json({ success: true, data: result.payments, pagination: result.pagination, count: result.payments.length });
    } catch (error: any) {
      console.error("AdminOrderController.getUnappliedPayments error:", error);
      return res.status(500).json({ success: false, message: "Failed to load payments needing review" });
    }
  },

  async getFraudReview(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const queueParam = req.query.queue;
      if (queueParam !== undefined && queueParam !== "cod" && queueParam !== "paid") {
        return res.status(400).json({ success: false, message: "queue must be 'cod' or 'paid'" });
      }
      const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 64) : undefined;

      const result = await AdminOrderService.getFraudReview({ page, limit, queue: queueParam as "cod" | "paid" | undefined, search });

      return res.json({
        success: true,
        data: result.orders,
        counts: result.counts,
        pagination: result.pagination,
        count: result.orders.length,
      });
    } catch (error: any) {
      console.error("AdminOrderController.getFraudReview error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch fraud review queue",
      });
    }
  },

  // =====================================================
  // STATUS ACTIONS
  // =====================================================

  /**
   * Confirm an order (COD or fraud-cleared)
   * PATCH /api/admin-orders/:id/confirm
   */
  async confirmOrder(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { note } = req.body;

      const result = await AdminOrderService.confirmOrder(id, adminId, note);

      return res.json({
        success: true,
        data: result,
        message: "Order confirmed successfully",
      });
    } catch (error: any) {
      console.error("AdminOrderController.confirmOrder error:", error);
      // Phase 4 (M-a): the order changed meanwhile (e.g. was cancelled) → 409.
      return res.status(error instanceof OrderStatusTransitionError ? error.statusCode : 400).json({
        success: false,
        ...(error instanceof OrderStatusTransitionError ? { code: error.code } : {}),
        message: error.message || "Failed to confirm order",
      });
    }
  },

  /**
   * Approve a fraud-held order
   * PATCH /api/admin-orders/:id/approve
   */
  async approveOrder(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { note } = req.body;

      const result = await AdminOrderService.approveOrder(id, adminId, note);

      return res.json({
        success: true,
        data: result,
        message: "Order approved and confirmed",
      });
    } catch (error: any) {
      console.error("AdminOrderController.approveOrder error:", error);
      // Phase 4 (M-a): the order changed meanwhile (e.g. was cancelled) → 409.
      return res.status(error instanceof OrderStatusTransitionError ? error.statusCode : 400).json({
        success: false,
        ...(error instanceof OrderStatusTransitionError ? { code: error.code } : {}),
        message: error.message || "Failed to approve order",
      });
    }
  },

  /**
   * Reject a fraud-held order
   * PATCH /api/admin-orders/:id/reject
   */
  async rejectOrder(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { reason } = req.body;

      if (!reason || reason.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: "A rejection reason is required",
        });
      }

      const result = await AdminOrderService.rejectOrder(
        id,
        adminId,
        reason.trim(),
      );

      return res.json({
        success: true,
        data: result,
        message: "Order rejected and cancelled",
      });
    } catch (error: any) {
      console.error("AdminOrderController.rejectOrder error:", error);
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to reject order",
      });
    }
  },

  /**
   * Force cancel an order
   * PATCH /api/admin-orders/:id/cancel
   */
  async cancelOrder(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { reason, reasonCategory, note } = req.body;

      const category = normalizeAdminCancelCategory(reasonCategory);
      if (!category) {
        return res.status(400).json({
          success: false,
          message: `Cancellation reason category is required (${ADMIN_CANCEL_CATEGORIES.join(", ")})`,
        });
      }

      const cancelNote = String(note ?? reason ?? "").trim();

      const result = await AdminOrderService.cancelOrder(
        id,
        adminId,
        cancelNote,
        category,
      );

      return res.json({
        success: true,
        data: result,
        message: "Order cancelled successfully",
      });
    } catch (error: any) {
      console.error("AdminOrderController.cancelOrder error:", error);
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to cancel order",
      });
    }
  },

  /**
   * Override order status (admin can set any valid status)
   * PATCH /api/admin-orders/:id/status
   */
  async updateStatus(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { status, note } = req.body;

      if (!status || !VALID_ORDER_STATUSES.includes(status)) {
        return res.status(400).json({
          success: false,
          message: `status must be one of: ${VALID_ORDER_STATUSES.join(", ")}`,
        });
      }

      const result = await AdminOrderService.updateStatus(
        id,
        adminId,
        status,
        note,
      );

      return res.json({
        success: true,
        data: result,
        message: `Order status updated from ${result.oldStatus} to ${result.newStatus}`,
      });
    } catch (error: any) {
      console.error("AdminOrderController.updateStatus error:", error);
      // Phase 3: refused transitions answer 422 / 409; everything else 400 as before.
      return res.status(error instanceof OrderStatusTransitionError ? error.statusCode : 400).json({
        success: false,
        ...(error instanceof OrderStatusTransitionError ? { code: error.code } : {}),
        message: error.message || "Failed to update order status",
      });
    }
  },

  /**
   * Override a specific VendorOrder status
   * PATCH /api/admin-orders/:id/vendor-orders/:vendorOrderId/status
   */
  async updateVendorOrderStatus(req: Request, res: Response) {
    try {
      // rawId = the real users-table id; the effective id is not FK-valid for audit_logs_userId
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id, vendorOrderId } = req.params;
      const { status, note } = req.body;

      if (!status || !VALID_ORDER_STATUSES.includes(status)) {
        return res.status(400).json({
          success: false,
          message: `status must be one of: ${VALID_ORDER_STATUSES.join(", ")}`,
        });
      }

      const result = await AdminOrderService.updateVendorOrderStatus(
        id,
        vendorOrderId,
        adminId,
        status,
        note,
      );

      return res.json({
        success: true,
        data: result,
        message: `Vendor order status updated from ${result.oldStatus} to ${result.newStatus}`,
      });
    } catch (error: any) {
      console.error(
        "AdminOrderController.updateVendorOrderStatus error:",
        error,
      );
      return res.status(error instanceof OrderStatusTransitionError ? error.statusCode : 400).json({
        success: false,
        ...(error instanceof OrderStatusTransitionError ? { code: error.code } : {}),
        message: error.message || "Failed to update vendor order status",
      });
    }
  },

  // =====================================================
  // REFUNDS
  // =====================================================

  /**
   * Get all refund records
   * GET /api/admin-orders/refunds
   */
  async getAllRefunds(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as RefundStatus | undefined;
      // PHASE 2 BATCH 1C-7B (G3): optional filters, fully backward-compatible
      const orderId = req.query.orderId as string | undefined;
      const refundId = req.query.refundId as string | undefined;

      const result = await AdminOrderService.getAllRefunds({
        page,
        limit,
        status,
        orderId,
        refundId,
      });

      return res.json({
        success: true,
        data: result.refunds,
        pagination: result.pagination,
        count: result.refunds.length,
      });
    } catch (error: any) {
      console.error("AdminOrderController.getAllRefunds error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch refunds",
      });
    }
  },

  // PHASE 2 BATCH 1C-7B (G3): single refund detail incl. RefundRecord (when
  // present) and associated VendorReturns.
  async getRefundById(req: Request, res: Response) {
    try {
      const { refundId } = req.params;
      const refund = await AdminOrderService.getRefundById(refundId);
      if (!refund) {
        return res.status(404).json({ success: false, message: "Refund not found" });
      }
      return res.json({ success: true, data: refund });
    } catch (error: any) {
      console.error("AdminOrderController.getRefundById error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch refund",
      });
    }
  },

  // PHASE 2 BATCH 1C-7B (G6): READ-ONLY refundable summary (H1 definition
  // mirrored; no writes). Admin/EMPLOYEE gate inherited from this router.
  async getRefundSummary(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const summary = await AdminOrderService.getRefundSummary(orderId);
      if (!summary) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
      return res.json({ success: true, data: summary });
    } catch (error: any) {
      console.error("AdminOrderController.getRefundSummary error:", error);
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to compute refund summary",
      });
    }
  },

  /**
   * Process/initiate a refund for an order (admin-triggered)
   * POST /api/admin-orders/:id/refund
   */
  async processRefund(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { id } = req.params;
      const { amount, reason, refundType, isGoodwill } = req.body;

      const parsedAmount = parseFloat(amount);
      if (!amount || isNaN(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: "A valid positive refund amount is required",
        });
      }

      if (!reason || reason.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: "Refund reason is required",
        });
      }

      if (!refundType || !VALID_REFUND_TYPES.includes(refundType)) {
        return res.status(400).json({
          success: false,
          message: `refundType must be one of: ${VALID_REFUND_TYPES.join(", ")}`,
        });
      }

      const refund = await AdminOrderService.processRefund(
        id,
        adminId,
        parsedAmount,
        reason.trim(),
        refundType,
      isGoodwill,
      );

      return res.status(201).json({
        success: true,
        data: refund,
        message: "Refund processed successfully",
      });
    } catch (error: any) {
      console.error("AdminOrderController.processRefund error:", error);
      // Phase 4 (H-2): approved / rejected by someone else meanwhile → 409, nothing executed.
      if (error instanceof RefundStateConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to process refund",
      });
    }
  },

  // PATCH /api/admin-orders/refunds/:refundId/approve  (body now accepts isGoodwill)
  async approveRefund(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      const { refundId } = req.params;
      const { amount, note, isGoodwill } = req.body;
      const parsedAmount = parseFloat(amount);
      if (!amount || isNaN(parsedAmount) || parsedAmount <= 0) {
        return res
          .status(400)
          .json({
            success: false,
            message: "A valid positive refund amount is required",
          });
      }
      const result = await AdminOrderService.approveRefund(
        refundId,
        adminId,
        parsedAmount,
        note,
        !!isGoodwill,
      );
      return res.json({
        success: true,
        data: result,
        message: "Return request approved",
      });
    } catch (error: any) {
      // Phase 4 (H-2): approved / rejected by someone else meanwhile → 409, nothing executed.
      if (error instanceof RefundStateConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      return res
        .status(400)
        .json({
          success: false,
          message: error.message || "Failed to approve refund",
        });
    }
  },
  /**
   * Resume a refund stuck in APPROVED/PROCESSING after a failed execution.
   * POST /api/admin-orders/refunds/:refundId/process
   * Body: { isGoodwill?: boolean }
   */
  async processApprovedRefund(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId)
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      const { refundId } = req.params;
      const result = await AdminOrderService.resumeRefund(
        refundId,
        adminId,
        !!req.body?.isGoodwill,
      );
      return res.json({
        success: true,
        data: result,
        message: "Refund processed",
      });
    } catch (error: any) {
      if (error instanceof RefundStateConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      return res
        .status(400)
        .json({
          success: false,
          message: error.message || "Failed to process refund",
        });
    }
  },
  /**
   * Reject a pending return/refund request
   * PATCH /api/admin-orders/refunds/:refundId/reject
   */
  async rejectRefund(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) {
        return res
          .status(401)
          .json({ success: false, message: "Unauthorized" });
      }

      const { refundId } = req.params;
      const { reason } = req.body;

      if (!reason || reason.trim().length === 0) {
        return res.status(400).json({
          success: false,
          message: "Rejection reason is required",
        });
      }

      const result = await AdminOrderService.rejectRefund(
        refundId,
        adminId,
        reason.trim(),
      );

      return res.json({
        success: true,
        data: result,
        message: "Return request rejected",
      });
    } catch (error: any) {
      console.error("AdminOrderController.rejectRefund error:", error);
      // Phase 4 (H-2): approved / rejected by someone else meanwhile → 409, nothing executed.
      if (error instanceof RefundStateConflictError) {
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to reject refund",
      });
    }
  },

  // POST /api/webhooks/pathao  and  POST /api/webhooks/redx
  // (normalizer maps provider payload -> this shape before calling)
  async handleCourierWebhook(req: Request, res: Response) {
    try {
      const {
        courierOrderId,
        newStatus,
        courierStatus,
        shipmentKind,
        messageEn,
        messageBn,
        location,
        timestamp,
        rawData,
        returnConsignmentId,
      } = req.body;
      const result = await AdminOrderService.processCourierStatusUpdate({
        courierOrderId,
        newStatus,
        courierStatus,
        shipmentKind,
        messageEn,
        messageBn,
        location,
        timestamp: timestamp instanceof Date ? timestamp : new Date(timestamp),
        rawData,
        returnConsignmentId,
      });
      // 1C-11 Phase 5 (B9): only claim success when the state transaction (and
      // any voucher posting attempted with it) actually completed.
      return res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      // 1C-11 Phase 5 (B9): a processing failure must NOT be acknowledged as
      // success — return 500 so providers that retry on 5xx can re-deliver.
      // Log a correlation id only; never the payload, stack traces or secrets.
      const correlationId = randomUUID();
      console.error(
        `[courier-webhook][${correlationId}] processing failed: ${error?.message ?? "unknown error"}`,
      );
      return res.status(500).json({
        success: false,
        message: "Webhook processing failed — the provider may retry",
        correlationId,
      });
    }
  },
  async simulateCourierWebhook  (req: Request, res: Response)  {
  try {
    const { courierOrderId } = req.params;
    const { newStatus, courierStatus, shipmentKind, messageEn, messageBn, location, timestamp, returnConsignmentId } = req.body;

    if (!newStatus || !courierStatus) {
      return res.status(400).json({ success: false, message: "newStatus and courierStatus are required" });
    }

    const result = await AdminOrderService.processCourierStatusUpdate({
      courierOrderId,
      newStatus,
      courierStatus,
      shipmentKind,
      messageEn,
      messageBn,
      location,
      timestamp: timestamp ? new Date(timestamp) : new Date(),
      returnConsignmentId,
      rawData: req.body,
    });

    res.status(200).json({ success: true, data: result });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }},
  async seedPlatformCOA (req: Request, res: Response) {
  try {
    const userId = (req as any).user.id; // adjust to your auth middleware's shape
    const created = await accountingService.seedPlatformCOA(userId);
    res.status(200).json({ success: true, createdCount: created.length, data: created });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
},

async seedVendorCOA  (req: Request, res: Response) {
  try {
    const userId = (req as any).user.id;
    const { vendorId } = req.params;
    const created = await accountingService.seedVendorCOA(vendorId, userId);
    res.status(200).json({ success: true, createdCount: created.length, data: created });
  } catch (error: any) {
    res.status(400).json({ success: false, message: error.message });
  }
},

  async getOrderCommissionSummary(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const data = await AdminOrderService.getOrderCommissionSummary(id);
      if (!data) return res.status(404).json({ success: false, message: "Order not found" });
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  },

  async getOrderVouchers(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const data = await AdminOrderService.getOrderVouchers(id);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  },

  // =====================================================
  // VENDOR ORDER ACCEPTANCE (P1-1)
  // =====================================================

  /**
   * Acceptance review queue — REJECTED/EXPIRED legs by default; pass
   * ?status=PENDING[&breachingOnly=1] for the actionable window.
   * GET /api/admin-orders/acceptance-queue?status=&page=&limit=
   */
  async getAcceptanceQueue(req: Request, res: Response) {
    try {
      const status = String(req.query.status ?? "").toUpperCase() || undefined;
      const data = await vendorOrderAcceptanceService.listQueue({
        status: status && ["PENDING", "REJECTED", "EXPIRED"].includes(status) ? status : undefined,
        breachingOnly: req.query.breachingOnly === "1" || req.query.breachingOnly === "true",
        page: req.query.page ? Number(req.query.page) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  },

  /**
   * Review a flagged acceptance leg.
   * POST /api/admin-orders/:id/vendor-orders/:vendorOrderId/acceptance-review
   * Body: { action: "REINSTATE" | "CANCEL", note?: string, reason?: string, reasonCategory?: string }
   * REINSTATE → back to PENDING with a fresh deadline (new attempt).
   * CANCEL → delegates to the whole-order cancel (affects ALL vendor legs).
   */
  async reviewAcceptance(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const { id: orderId, vendorOrderId } = req.params;
      const { action, note, reason, reasonCategory } = req.body ?? {};

      if (action === "REINSTATE") {
        const result = await vendorOrderAcceptanceService.reinstate(
          vendorOrderId,
          adminId,
          note ? String(note) : undefined,
        );
        if (!result.ok) {
          return res.status(409).json({
            success: false,
            message: "This leg can't be reinstated — it must still be CONFIRMED and flagged REJECTED/EXPIRED, with the order not cancelled.",
          });
        }
        return res.json({ success: true, message: "Order reinstated for acceptance" });
      }

      if (action === "CANCEL") {
        const category = normalizeAdminCancelCategory(reasonCategory);
        if (!category) {
          return res.status(400).json({
            success: false,
            message: `reasonCategory is required (${ADMIN_CANCEL_CATEGORIES.join(", ")})`,
          });
        }
        // CANCEL cancels the WHOLE master order (all vendor legs) — same as
        // the existing admin cancel; this is intentional, not per-leg.
        const result = await AdminOrderService.cancelOrder(
          orderId,
          adminId,
          String(note ?? reason ?? "Acceptance review cancellation").trim(),
          category,
        );
        return res.json({ success: true, data: result, message: "Order cancelled" });
      }

      return res.status(400).json({ success: false, message: 'action must be "REINSTATE" or "CANCEL"' });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e.message || "Acceptance review failed" });
    }
  },

  /**
   * Send a manual pre-expiry reminder to the vendor for one leg.
   * POST /api/admin-orders/:id/vendor-orders/:vendorOrderId/acceptance-reminder
   * Cooldown-guarded; records a REMINDER_MANUAL acceptance event.
   */
  async sendAcceptanceReminder(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const { id: orderId, vendorOrderId } = req.params;
      const result = await vendorOrderAcceptanceService.sendManualReminder(orderId, vendorOrderId, adminId);
      return res.json({ success: true, data: result, message: result.delivered ? "Reminder sent to the vendor" : "Reminder recorded but delivery failed" });
    } catch (e: any) {
      const status = e?.code === "ACCEPTANCE_NOT_PENDING" || e?.code === "DEADLINE_PASSED" ? 409
        : e?.code === "REMINDER_COOLDOWN" ? 429
        : 400;
      return res.status(status).json({ success: false, code: e?.code, message: e.message || "Couldn't send the reminder" });
    }
  },

  /**
   * GET /api/admin-orders/acceptance-settings — configured window (hours).
   */
  async getAcceptanceSettings(_req: Request, res: Response) {
    try {
      const hours = await vendorOrderAcceptanceService.getAcceptanceHours();
      return res.json({ success: true, data: { hours } });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  },

  /**
   * PUT /api/admin-orders/acceptance-settings — set the window in hours.
   * Body: { hours: number, note?: string }. Existing deadlines are immutable.
   */
  async setAcceptanceSettings(req: Request, res: Response) {
    try {
      const adminId = req.user?.rawId ?? req.user?.id;
      if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const hours = Number(req.body?.hours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
        return res.status(400).json({ success: false, message: "hours must be a number between 1 and 720" });
      }
      const data = await vendorOrderAcceptanceService.setAcceptanceHours(hours, adminId, req.body?.note);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e.message || "Failed to update acceptance settings" });
    }
  },
};
