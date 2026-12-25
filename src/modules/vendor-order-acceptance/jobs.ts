// src/modules/vendor-order-acceptance/jobs.ts
//
// P1-1: acceptance timeout job. Runs every 5 minutes behind the job-runner's
// Redis lock (single instance, JOBS_ENABLED-gated — see server.ts).
//
// Idempotent and race-safe: each leg is flipped by a guarded updateMany on
// {status:'CONFIRMED', acceptanceStatus:'PENDING', acceptanceDeadlineAt < now,
// acceptedAt:null} — the same predicate family the vendor accept path uses,
// so a concurrent acceptance always wins (the job then sees count=0 and
// writes nothing, not even an event). Legs with NULL deadline (legacy) are
// never matched. EXPIRED is a flag only — no cancellation, stock release,
// refund, or accounting side effects.

import type { JobDefinition } from "../../jobs/job-runner.ts";
import { prismaDirect } from "../../config/prisma.ts";
import { notifyAdmins } from "../../lib/notify.ts";
import { recordNotification } from "../../lib/notify.ts";
import { vendorOrderAcceptanceService } from "./service.ts";

const BATCH_SIZE = 200;
const LOCK_TTL_MS = 2 * 60 * 1000;

export function vendorOrderAcceptanceJobs(): JobDefinition[] {
  return [
    {
      name: "vendor-order:acceptance-timeout",
      intervalMs: 5 * 60 * 1000,
      lockTtlMs: LOCK_TTL_MS,
      run: async ({ now, signal }) => {
        const candidates = await prismaDirect.vendorOrder.findMany({
          where: {
            status: "CONFIRMED",
            acceptanceStatus: "PENDING",
            acceptedAt: null,
            acceptanceDeadlineAt: { lt: now },
          },
          select: { id: true, vendorId: true, orderId: true, acceptanceDeadlineAt: true },
          orderBy: { acceptanceDeadlineAt: "asc" },
          take: BATCH_SIZE,
        });
        if (!candidates.length) return;

        let expired = 0;
        for (const vo of candidates) {
          if (signal.aborted) break;
          const moved = await prismaDirect.$transaction(async (tx) => {
            const claim = await tx.vendorOrder.updateMany({
              where: {
                id: vo.id,
                status: "CONFIRMED",
                acceptanceStatus: "PENDING",
                acceptedAt: null,
                acceptanceDeadlineAt: { lt: now },
              },
              data: { acceptanceStatus: "EXPIRED", expiredAt: now },
            });
            if (claim.count !== 1) return false;
            await tx.vendorOrderAcceptanceEvent.create({
              data: {
                vendorOrderId: vo.id,
                event: "EXPIRED",
                actorType: "SYSTEM",
                actorId: null,
                deadlineAt: vo.acceptanceDeadlineAt,
              },
            });
            await tx.auditLog.create({
              data: {
                action: "VENDOR_ORDER_ACCEPTANCE_EXPIRED",
                entity: "VendorOrder",
                entityId: vo.id,
                newData: { orderId: vo.orderId, deadlineAt: vo.acceptanceDeadlineAt?.toISOString() },
              },
            });
            return true;
          });
          if (!moved) continue;
          expired += 1;

          await notifyAdmins({
            type: "ORDER",
            title: "Order acceptance expired",
            message: `Vendor order ${vo.id} (order ${vo.orderId}) was not accepted before its deadline — awaiting admin review.`,
            orderId: vo.orderId,
            actionUrl: `/admin-dashboard/order?focus=acceptance&order=${vo.orderId}&vendorOrder=${vo.id}`,
          }).catch(() => {});
          await recordNotification(prismaDirect, {
            data: {
              type: "ORDER",
              title: "Acceptance window expired",
              message: "The acceptance window for this order has expired and is awaiting review. Contact support if needed.",
              targetType: "VENDOR",
              targetId: vo.vendorId,
              orderId: vo.orderId,
            },
          }).catch(() => {});
        }
        if (expired) {
          console.log(`[vendor-order-acceptance] expired ${expired} leg(s)`);
        }
      },
    },
    {
      // Pre-expiry vendor reminders: REMINDER_60M (~1h before) and
      // REMINDER_15M (~15m before), each at most once per leg — the audit
      // event row is the idempotency record. Same runner/lock/gates as the
      // timeout job (JOBS_ENABLED=1 or VENDOR_ACCEPTANCE_JOBS_ENABLED=1).
      name: "vendor-order:acceptance-reminder",
      intervalMs: 5 * 60 * 1000,
      lockTtlMs: LOCK_TTL_MS,
      run: async ({ now, signal }) => {
        if (signal.aborted) return;
        const result = await vendorOrderAcceptanceService.sendDueAutoReminders(now);
        if (result.sent) {
          console.log(`[vendor-order-acceptance] sent ${result.sent} reminder(s) across ${result.scanned} pending leg(s)`);
        }
      },
    },
  ];
}
