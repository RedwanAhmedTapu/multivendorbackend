// src/modules/vendor-order-acceptance/service.ts
//
// P1-1: vendor order acceptance lifecycle.
//
// acceptanceStatus is a String current-state cache on vendor_orders
// (PENDING|ACCEPTED|REJECTED|EXPIRED|NOT_APPLICABLE); the append-only
// vendor_order_acceptance_events table is the history. Every mutation here
// is a guarded updateMany + event insert inside ONE transaction — the
// guarded predicate is what makes accept/reject/expire/reinstate mutually
// exclusive under concurrency (loser gets count=0 and writes nothing).
//
// Rejection and expiry NEVER cancel the order, release stock, or touch
// payment/accounting — they only flag the leg for admin review.

import { prismaDirect } from "../../config/prisma.ts";
import { recordNotification, notifyAdmins } from "../../lib/notify.ts";
import { resolveAcceptanceDeadline, resolveAcceptanceHours, ACCEPTANCE_HOURS_SETTING_KEY } from "./deadline.ts";

const ACCEPTANCE_PENDING_PREDICATE = {
  status: "CONFIRMED",
  acceptanceStatus: "PENDING",
  acceptedAt: null,
} as const;

function acceptanceEventData(
  vendorOrderId: string,
  event: string,
  actorType: string,
  actorId: string | null,
  extra: { reason?: string | null; deadlineAt?: Date | null } = {},
) {
  return {
    vendorOrderId,
    event,
    actorType,
    actorId,
    reason: extra.reason ?? null,
    deadlineAt: extra.deadlineAt ?? null,
  };
}

export const vendorOrderAcceptanceService = {
  /**
   * Vendor accepts: guarded CONFIRMED→PROCESSING. Only callable while
   * acceptanceStatus='PENDING' — REJECTED/EXPIRED legs are refused here AND
   * in the generic updateStatus path (same predicate enforced there).
   */
  async accept(vendorOrderId: string, vendorId: string) {
    const vendorOrder = await prismaDirect.vendorOrder.findUnique({
      where: { id: vendorOrderId },
      select: { id: true, vendorId: true, status: true, acceptanceStatus: true, orderId: true },
    });
    if (!vendorOrder) throw new Error("Vendor order not found");
    if (vendorOrder.vendorId !== vendorId) throw new Error("Unauthorized");

    const updated = await prismaDirect.$transaction(async (tx) => {
      const moved = await tx.vendorOrder.updateMany({
        where: { id: vendorOrderId, vendorId, ...ACCEPTANCE_PENDING_PREDICATE },
        data: {
          status: "PROCESSING",
          acceptanceStatus: "ACCEPTED",
          acceptedAt: new Date(),
        },
      });
      if (moved.count !== 1) {
        const err: any = new Error(
          `Cannot accept this order (status ${vendorOrder.status}, acceptance ${vendorOrder.acceptanceStatus}).`,
        );
        err.code = "ACCEPTANCE_NOT_PENDING";
        throw err;
      }
      await tx.vendorOrderStatusEvent.create({
        data: {
          vendorOrderId,
          fromStatus: "CONFIRMED",
          toStatus: "PROCESSING",
          actorType: "VENDOR",
          actorId: vendorId,
        },
      });
      await tx.vendorOrderAcceptanceEvent.create({
        data: acceptanceEventData(vendorOrderId, "ACCEPTED", "VENDOR", vendorId),
      });
      const { recalculateMasterOrderStatus } = await import("../../services/vendor.order.service.ts");
      await recalculateMasterOrderStatus(tx, vendorOrder.orderId);
      return tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId } });
    });

    await recordNotification(prismaDirect, {
      data: {
        type: "ORDER",
        title: "Order accepted",
        message: `Vendor order ${vendorOrderId} was accepted and moved to processing.`,
        targetType: "VENDOR",
        targetId: vendorId,
        orderId: vendorOrder.orderId,
      },
    });
    return updated;
  },

  /**
   * Vendor rejects with a mandatory reason. Sets acceptanceStatus=REJECTED
   * only — OrderStatus stays CONFIRMED; no stock/payment/accounting effect.
   * Admin resolves via the acceptance review queue.
   */
  async reject(vendorOrderId: string, vendorId: string, requesterId: string, reason: string) {
    const vendorOrder = await prismaDirect.vendorOrder.findUnique({
      where: { id: vendorOrderId },
      select: { id: true, vendorId: true, status: true, acceptanceStatus: true, orderId: true },
    });
    if (!vendorOrder) throw new Error("Vendor order not found");
    if (vendorOrder.vendorId !== vendorId) throw new Error("Unauthorized");

    const text = String(reason ?? "").trim();
    if (text.length < 5) throw new Error("Please give a reason (at least 5 characters)");
    if (text.length > 500) throw new Error("Reason is too long (max 500 characters)");

    await prismaDirect.$transaction(async (tx) => {
      const moved = await tx.vendorOrder.updateMany({
        where: { id: vendorOrderId, vendorId, ...ACCEPTANCE_PENDING_PREDICATE },
        data: {
          acceptanceStatus: "REJECTED",
          rejectedAt: new Date(),
          rejectedById: requesterId,
          rejectionReason: text,
        },
      });
      if (moved.count !== 1) {
        const err: any = new Error(
          `Cannot reject this order (status ${vendorOrder.status}, acceptance ${vendorOrder.acceptanceStatus}).`,
        );
        err.code = "ACCEPTANCE_NOT_PENDING";
        throw err;
      }
      await tx.vendorOrderAcceptanceEvent.create({
        data: acceptanceEventData(vendorOrderId, "REJECTED", "VENDOR", requesterId, { reason: text }),
      });
      await tx.auditLog.create({
        data: {
          action: "VENDOR_ORDER_REJECTED",
          entity: "VendorOrder",
          entityId: vendorOrderId,
          newData: { reason: text, requestedBy: requesterId, orderId: vendorOrder.orderId },
          userId: requesterId,
        },
      });
    });

    await notifyAdmins({
      type: "ORDER",
      title: "Vendor rejected an order",
      message: `Vendor ${vendorId} rejected order leg ${vendorOrderId}: ${text}`,
      orderId: vendorOrder.orderId,
    }).catch(() => {});
    await recordNotification(prismaDirect, {
      data: {
        type: "ORDER",
        title: "Order rejection recorded",
        message: "Your rejection was recorded and is awaiting admin review.",
        targetType: "VENDOR",
        targetId: vendorId,
        orderId: vendorOrder.orderId,
      },
    });
    return { success: true };
  },

  /**
   * Admin REINSTATE: the only path REJECTED/EXPIRED → PENDING. Starts a new
   * acceptance attempt — new deadline resolved once, reject/expire fields
   * cleared, REINSTATED event appended; all prior events preserved.
   */
  async reinstate(vendorOrderId: string, adminId: string, note?: string) {
    const deadline = await resolveAcceptanceDeadline();
    const result = await prismaDirect.$transaction(async (tx) => {
      const moved = await tx.vendorOrder.updateMany({
        where: {
          id: vendorOrderId,
          status: "CONFIRMED",
          acceptanceStatus: { in: ["REJECTED", "EXPIRED"] },
          acceptedAt: null,
          order: { status: { notIn: ["CANCELLED", "REFUNDED"] } },
        },
        data: {
          acceptanceStatus: "PENDING",
          acceptanceDeadlineAt: deadline,
          rejectedAt: null,
          rejectedById: null,
          rejectionReason: null,
          expiredAt: null,
        },
      });
      if (moved.count !== 1) return { ok: false as const };
      await tx.vendorOrderAcceptanceEvent.create({
        data: acceptanceEventData(vendorOrderId, "REINSTATED", "ADMIN", adminId, {
          reason: note ?? null,
          deadlineAt: deadline,
        }),
      });
      await tx.auditLog.create({
        data: {
          action: "VENDOR_ORDER_ACCEPTANCE_REINSTATED",
          entity: "VendorOrder",
          entityId: vendorOrderId,
          newData: { deadlineAt: deadline.toISOString(), note },
          userId: adminId,
        },
      });
      return { ok: true as const };
    });
    return result;
  },

  /** Acceptance history for a leg (drawer timeline / admin review). */
  async getEvents(vendorOrderId: string) {
    return prismaDirect.vendorOrderAcceptanceEvent.findMany({
      where: { vendorOrderId },
      orderBy: { createdAt: "asc" },
    });
  },

  /**
   * Admin acceptance review queue. status=REJECTED|EXPIRED lists flagged
   * legs; status=PENDING lists actionable legs (optionally only those
   * past/near deadline via `breachingOnly`). Legacy PENDING legs with a
   * NULL deadline are included but marked via acceptanceDeadlineAt=null.
   */
  async listQueue(opts: { status?: string; breachingOnly?: boolean; page?: number; limit?: number }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
    const where: any = { status: "CONFIRMED" };
    if (opts.status === "REJECTED" || opts.status === "EXPIRED") {
      where.acceptanceStatus = opts.status;
    } else if (opts.status === "PENDING") {
      where.acceptanceStatus = "PENDING";
      if (opts.breachingOnly) where.acceptanceDeadlineAt = { lt: new Date() };
    } else {
      where.acceptanceStatus = { in: ["REJECTED", "EXPIRED"] };
    }
    const [total, rows] = await Promise.all([
      prismaDirect.vendorOrder.count({ where }),
      prismaDirect.vendorOrder.findMany({
        where,
        orderBy: [{ acceptanceDeadlineAt: "asc" }, { createdAt: "asc" }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          orderId: true,
          vendorId: true,
          status: true,
          acceptanceStatus: true,
          acceptanceDeadlineAt: true,
          rejectedAt: true,
          rejectedById: true,
          rejectionReason: true,
          expiredAt: true,
          acceptedAt: true,
          createdAt: true,
          vendor: { select: { storeName: true } },
          order: {
            select: {
              orderNumber: true,
              status: true,
              paymentmethod: true,
              paymentStatus: true,
              totalAmount: true,
              user: { select: { name: true, email: true, phone: true } },
            },
          },
        },
      }),
    ]);
    return { total, page, limit, rows };
  },

  /** Configured acceptance window in hours (admin-editable). */
  async getAcceptanceHours() {
    return resolveAcceptanceHours();
  },

  /** Update the acceptance window; existing deadlines stay immutable. */
  async setAcceptanceHours(hours: number, adminId: string, note?: string) {
    const value = String(Math.max(1, Math.min(24 * 30, Math.floor(hours))));
    await prismaDirect.platformSettings.upsert({
      where: { key: ACCEPTANCE_HOURS_SETTING_KEY },
      update: { value, note: note ?? "Vendor order acceptance window (hours)" },
      create: { key: ACCEPTANCE_HOURS_SETTING_KEY, value, note: note ?? "Vendor order acceptance window (hours)" },
    });
    await prismaDirect.auditLog.create({
      data: {
        action: "VENDOR_ORDER_ACCEPTANCE_HOURS_UPDATED",
        entity: "PlatformSettings",
        entityId: ACCEPTANCE_HOURS_SETTING_KEY,
        newData: { hours: value, note },
        userId: adminId,
      },
    });
    return { hours: Number(value) };
  },
};
