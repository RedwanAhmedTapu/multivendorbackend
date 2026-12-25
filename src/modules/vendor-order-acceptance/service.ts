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
import { recordNotification, notifyAdmins, notifyVendor } from "../../lib/notify.ts";
import { resolveAcceptanceDeadline, resolveAcceptanceHours, resolveReminderCooldownMinutes, ACCEPTANCE_HOURS_SETTING_KEY } from "./deadline.ts";

const ACCEPTANCE_PENDING_PREDICATE = {
  status: "CONFIRMED",
  acceptanceStatus: "PENDING",
  acceptedAt: null,
} as const;

// Reminder audit events reuse vendor_order_acceptance_events — the event
// string is free-form, so reminder attempts are first-class history rows.
export const REMINDER_EVENT_60M = "REMINDER_60M";
export const REMINDER_EVENT_15M = "REMINDER_15M";
export const REMINDER_EVENT_MANUAL = "REMINDER_MANUAL";
export const REMINDER_EVENT_PREFIX = "REMINDER";

/** Auto-reminder windows (ms before deadline). The 5-min job tick means a
 *  reminder can fire up to one interval early — windows are padded by 5m. */
export const REMINDER_60M_WINDOW_MS = 65 * 60_000;
export const REMINDER_15M_WINDOW_MS = 20 * 60_000;

function remainingLabel(deadline: Date, now: Date): string {
  const ms = deadline.getTime() - now.getTime();
  if (ms <= 0) return "expired";
  const h = Math.floor(ms / 3600_000);
  const m = Math.ceil((ms % 3600_000) / 60_000);
  return h > 0 ? `about ${h}h ${m}m` : `about ${m}m`;
}

/**
 * Deliver one reminder: append the audit event FIRST (marks the attempt so
 * retries/concurrent workers can't double-send), then notify the vendor and
 * stamp the delivery outcome onto the event's reason ("sent" /
 * "failed: <err>"). Returns the created event row.
 */
async function deliverReminder(
  vo: { id: string; vendorId: string; orderId: string; acceptanceDeadlineAt: Date | null },
  eventKey: string,
  actorType: "SYSTEM" | "ADMIN",
  actorId: string | null,
  orderNumber: string | null | undefined,
  now: Date,
) {
  const event = await prismaDirect.vendorOrderAcceptanceEvent.create({
    data: acceptanceEventData(vo.id, eventKey, actorType, actorId, {
      reason: "pending",
      deadlineAt: vo.acceptanceDeadlineAt,
    }),
  });
  const remaining = vo.acceptanceDeadlineAt ? remainingLabel(vo.acceptanceDeadlineAt, now) : "";
  try {
    await notifyVendor(vo.vendorId, {
      type: "ORDER",
      title: "Order acceptance reminder",
      message: `Order ${orderNumber ?? vo.orderId} still needs your accept/reject decision — ${remaining} left before the acceptance deadline.`,
      actionUrl: `/vendor-dashboard/orders?vendorOrder=${vo.id}`,
      orderId: vo.orderId,
      meta: { vendorOrderId: vo.id, reminderType: eventKey },
    });
    await prismaDirect.vendorOrderAcceptanceEvent.update({
      where: { id: event.id },
      data: { reason: "sent" },
    });
    return { eventId: event.id, delivered: true as const };
  } catch (err: any) {
    await prismaDirect.vendorOrderAcceptanceEvent.update({
      where: { id: event.id },
      data: { reason: `failed: ${String(err?.message ?? err).slice(0, 200)}` },
    }).catch(() => {});
    return { eventId: event.id, delivered: false as const };
  }
}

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
      actionUrl: `/admin-dashboard/order?focus=acceptance&order=${vendorOrder.orderId}&vendorOrder=${vendorOrderId}`,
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

  /**
   * Admin manual reminder — notifies the vendor before the deadline. One
   * REMINDER_MANUAL event per leg per cooldown window (configurable via
   * platformSettings "vendor_order_acceptance_reminder_cooldown_minutes",
   * default 60). Automatic REMINDER_60M/15M events don't count toward it.
   */
  async sendManualReminder(orderId: string, vendorOrderId: string, adminId: string) {
    const vo = await prismaDirect.vendorOrder.findUnique({
      where: { id: vendorOrderId },
      select: {
        id: true, vendorId: true, orderId: true, status: true,
        acceptanceStatus: true, acceptedAt: true, acceptanceDeadlineAt: true,
        order: { select: { orderNumber: true } },
      },
    });
    if (!vo) throw new Error("Vendor order not found");
    if (vo.orderId !== orderId) {
      const err: any = new Error("Vendor order does not belong to this order");
      err.code = "LEG_ORDER_MISMATCH";
      throw err;
    }
    if (!(vo.status === "CONFIRMED" && vo.acceptanceStatus === "PENDING" && vo.acceptedAt === null)) {
      const err: any = new Error(`Cannot remind — this leg is not awaiting acceptance (status ${vo.status}, acceptance ${vo.acceptanceStatus}).`);
      err.code = "ACCEPTANCE_NOT_PENDING";
      throw err;
    }
    if (!vo.acceptanceDeadlineAt || vo.acceptanceDeadlineAt.getTime() <= Date.now()) {
      const err: any = new Error("Cannot remind — the acceptance deadline has already passed or is unset.");
      err.code = "DEADLINE_PASSED";
      throw err;
    }

    const cooldownMin = await resolveReminderCooldownMinutes();
    const since = new Date(Date.now() - cooldownMin * 60_000);
    const recent = await prismaDirect.vendorOrderAcceptanceEvent.findFirst({
      where: { vendorOrderId, event: REMINDER_EVENT_MANUAL, createdAt: { gte: since } },
      select: { id: true, createdAt: true },
    });
    if (recent) {
      const err: any = new Error(`A reminder was already sent ${Math.max(1, Math.round((Date.now() - recent.createdAt.getTime()) / 60_000))} minute(s) ago — cooldown is ${cooldownMin} minute(s).`);
      err.code = "REMINDER_COOLDOWN";
      err.retryAfterMinutes = cooldownMin;
      throw err;
    }

    const result = await deliverReminder(vo, REMINDER_EVENT_MANUAL, "ADMIN", adminId, vo.order?.orderNumber, new Date());
    await prismaDirect.auditLog.create({
      data: {
        action: "VENDOR_ORDER_ACCEPTANCE_REMINDER_SENT",
        entity: "VendorOrder",
        entityId: vendorOrderId,
        newData: { orderId: vo.orderId, eventId: result.eventId, delivered: result.delivered },
        userId: adminId,
      },
    });
    return { ok: true, delivered: result.delivered, eventId: result.eventId, retryAfterMinutes: cooldownMin };
  },

  /**
   * Automatic pre-expiry reminders — called by the job runner. Sends
   * REMINDER_60M when the deadline is within ~65m and REMINDER_15M within
   * ~20m, each at most once per leg (the event row IS the idempotency
   * record; the job's Redis lock prevents concurrent workers). Only
   * CONFIRMED+PENDING legs with a future deadline qualify.
   */
  async sendDueAutoReminders(now: Date) {
    const candidates = await prismaDirect.vendorOrder.findMany({
      where: {
        ...ACCEPTANCE_PENDING_PREDICATE,
        acceptanceDeadlineAt: { gt: now, lte: new Date(now.getTime() + REMINDER_60M_WINDOW_MS) },
      },
      select: {
        id: true, vendorId: true, orderId: true, acceptanceDeadlineAt: true,
        order: { select: { orderNumber: true } },
      },
      orderBy: { acceptanceDeadlineAt: "asc" },
      take: 200,
    });
    if (!candidates.length) return { scanned: 0, sent: 0 };

    const prior = await prismaDirect.vendorOrderAcceptanceEvent.findMany({
      where: {
        vendorOrderId: { in: candidates.map((c) => c.id) },
        event: { in: [REMINDER_EVENT_60M, REMINDER_EVENT_15M] },
      },
      select: { vendorOrderId: true, event: true },
    });
    const sentKeys = new Set(prior.map((e) => `${e.vendorOrderId}:${e.event}`));

    let sent = 0;
    for (const vo of candidates) {
      const remaining = vo.acceptanceDeadlineAt!.getTime() - now.getTime();
      // Most-urgent-wins: inside the 15m window only REMINDER_15M fires, so a
      // late-starting job never double-notifies a leg that missed the 1h mark.
      const key = remaining <= REMINDER_15M_WINDOW_MS ? REMINDER_EVENT_15M : REMINDER_EVENT_60M;
      if (sentKeys.has(`${vo.id}:${key}`)) continue;
      const r = await deliverReminder(vo, key, "SYSTEM", null, vo.order?.orderNumber, now);
      if (r.delivered) sent += 1;
      sentKeys.add(`${vo.id}:${key}`); // attempt recorded either way — no resend this run
    }
    return { scanned: candidates.length, sent };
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
          // Recent acceptance attempts — lets the queue explain REJECTED /
          // EXPIRED legs (reason, deadline) without a second request.
          acceptanceEvents: {
            orderBy: { createdAt: "desc" as const },
            take: 3,
            select: {
              id: true,
              event: true,
              actorType: true,
              reason: true,
              deadlineAt: true,
              createdAt: true,
            },
          },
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
    // Reminder audit rows (REMINDER_*) ride along per row — powers "last
    // reminder" + delivery status in the queue. Separate query because Prisma
    // can't alias the acceptanceEvents relation with a different filter.
    const ids = rows.map((r) => r.id);
    const reminderRows = ids.length
      ? await prismaDirect.vendorOrderAcceptanceEvent.findMany({
          where: { vendorOrderId: { in: ids }, event: { startsWith: REMINDER_EVENT_PREFIX } },
          orderBy: { createdAt: "desc" },
          select: { id: true, vendorOrderId: true, event: true, actorType: true, reason: true, createdAt: true },
        })
      : [];
    const remindersByLeg = new Map<string, typeof reminderRows>();
    for (const e of reminderRows) {
      const list = remindersByLeg.get(e.vendorOrderId) ?? [];
      if (list.length < 5) {
        list.push(e);
        remindersByLeg.set(e.vendorOrderId, list);
      }
    }
    const out = rows.map((r) => ({ ...r, reminderEvents: remindersByLeg.get(r.id) ?? [] }));
    return { total, page, limit, rows: out };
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
