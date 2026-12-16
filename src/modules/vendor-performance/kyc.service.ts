// src/modules/vendor-performance/kyc.service.ts
//
// Phase 2: daily KYC sweep.
//   - an approved time-boxed document with no expiresAt becomes EXPIRY_UNKNOWN
//     (half credit, never restricts);
//   - a document past expiresAt becomes EXPIRED;
//   - reminders fire once per (document, 30/15/7 window) via the
//     vendor_kyc_notices unique key;
//   - once expiresAt + graceDays has passed, Vendor.kycRestrictedAt is set
//     (consumers pause listings; Vendor.status is never rewritten);
//   - when the vendor becomes valid again the flag is cleared automatically
//     on the next run, so renewing + re-verifying releases the store.

import { prismaDirect } from "../../config/prisma.ts";
import { emitNotificationFields } from "../../lib/notify.ts";
import { documentRequiresExpiry, VENDOR_DOCUMENT_TYPES } from "../../constants/vendor-documents.ts";
import {
  daysUntilExpiry,
  expiryNoticeWindow,
  shouldRestrictKyc,
  type KycConfig,
  type KycDocumentLike,
} from "./kyc.ts";
import {
  DEFAULT_PERFORMANCE_CONFIG,
  type VendorPerformanceConfig,
} from "./performance.config.ts";

export interface KycSweepLogger {
  info(msg: string): void;
  error(msg: string, err?: unknown): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type KycDb = any;

export interface KycSweepDeps {
  db?: KycDb;
  config?: VendorPerformanceConfig;
  logger?: KycSweepLogger;
}

interface SweepDocument extends KycDocumentLike {
  id: string;
}

interface SweepVendor {
  id: string;
  accountType: string;
  vatRegistered: boolean;
  kycRestrictedAt: Date | null;
  documents: SweepDocument[];
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

export function createKycSweepService(deps: KycSweepDeps = {}) {
  const db: KycDb = deps.db ?? prismaDirect;
  const config = deps.config ?? DEFAULT_PERFORMANCE_CONFIG;
  const logger = deps.logger ?? console;
  const kycConfig: KycConfig = {
    graceDays: config.kycGraceDays,
    noticeWindows: config.expiryNoticeWindows,
  };

  async function sweepVendor(vendor: SweepVendor, now: Date) {
    const updates: { id: string; verificationStatus: string }[] = [];
    const after: SweepDocument[] = vendor.documents.map((doc) => ({ ...doc }));

    for (const doc of vendor.documents) {
      if (!documentRequiresExpiry(doc.type)) continue;
      if (!doc.expiresAt) {
        if (doc.status === "APPROVED") {
          updates.push({ id: doc.id, verificationStatus: "EXPIRY_UNKNOWN" });
        }
        continue;
      }
      if (
        doc.expiresAt.getTime() <= now.getTime() &&
        (doc.status === "APPROVED" || doc.status === "EXPIRY_UNKNOWN")
      ) {
        updates.push({ id: doc.id, verificationStatus: "EXPIRED" });
      }
    }

    for (const update of updates) {
      const doc = after.find((d) => d.id === update.id);
      if (doc) doc.status = update.verificationStatus;
    }

    const candidates: { documentId: string; window: number; days: number; label: string; expiresAt: Date }[] = [];
    for (const doc of after) {
      if (!documentRequiresExpiry(doc.type) || !doc.expiresAt || doc.status !== "APPROVED") continue;
      const days = daysUntilExpiry(doc.expiresAt, now);
      const window = expiryNoticeWindow(days, config.expiryNoticeWindows);
      if (window === null) continue;
      candidates.push({
        documentId: doc.id,
        window,
        days,
        label: VENDOR_DOCUMENT_TYPES[doc.type as keyof typeof VENDOR_DOCUMENT_TYPES]?.label ?? doc.type,
        expiresAt: doc.expiresAt,
      });
    }

    let reminders: typeof candidates = [];
    if (candidates.length) {
      const existing: { documentId: string; window: number }[] = await db.vendorKycNotice.findMany({
        where: { documentId: { in: candidates.map((c) => c.documentId) } },
        select: { documentId: true, window: true },
      });
      const seen = new Set(existing.map((row) => `${row.documentId}:${row.window}`));
      reminders = candidates.filter((c) => !seen.has(`${c.documentId}:${c.window}`));
    }

    const ctx = { accountType: vendor.accountType, vatRegistered: vendor.vatRegistered };
    const shouldRestrict = shouldRestrictKyc(after, ctx, now, kycConfig);
    let restrictionUpdate: { kycRestrictedAt: Date | null } | null = null;
    if (shouldRestrict && !vendor.kycRestrictedAt) restrictionUpdate = { kycRestrictedAt: now };
    if (!shouldRestrict && vendor.kycRestrictedAt) restrictionUpdate = { kycRestrictedAt: null };

    if (!updates.length && !reminders.length && !restrictionUpdate) {
      return { expired: 0, expiryUnknown: 0, reminders: 0, restricted: 0, cleared: 0 };
    }

    await db.$transaction(async (tx: KycDb) => {
      for (const update of updates) {
        await tx.vendorDocument.update({
          where: { id: update.id },
          data: { verificationStatus: update.verificationStatus },
        });
      }
      if (reminders.length) {
        await tx.vendorKycNotice.createMany({
          data: reminders.map((reminder) => ({
            documentId: reminder.documentId,
            window: reminder.window,
          })),
          skipDuplicates: true,
        });
        await tx.notification.createMany({
          data: reminders.map((reminder) => ({
            type: "SYSTEM",
            title: `${reminder.label} expiring soon`,
            message:
              `Your ${reminder.label} expires on ${isoDay(reminder.expiresAt)} ` +
              `(${Math.max(0, reminder.days)} day(s) left). Renew it before expiry to keep your store active.`,
            targetType: "VENDOR",
            targetId: vendor.id,
            actionUrl: "/vendor-dashboard/profile?tab=documents",
          })),
        });
        // createMany returns no rows — push one socket event per reminder so
        // connected vendors see the alert without waiting for a refetch.
        for (const reminder of reminders) {
          emitNotificationFields(
            { targetType: "VENDOR", targetId: vendor.id },
            {
              type: "SYSTEM",
              title: `${reminder.label} expiring soon`,
              message:
                `Your ${reminder.label} expires on ${isoDay(reminder.expiresAt)} ` +
                `(${Math.max(0, reminder.days)} day(s) left). Renew it before expiry to keep your store active.`,
              actionUrl: "/vendor-dashboard/profile?tab=documents",
            },
          );
        }
      }
      if (restrictionUpdate) {
        await tx.vendor.update({ where: { id: vendor.id }, data: restrictionUpdate });
      }
    });

    return {
      expired: updates.filter((u) => u.verificationStatus === "EXPIRED").length,
      expiryUnknown: updates.filter((u) => u.verificationStatus === "EXPIRY_UNKNOWN").length,
      reminders: reminders.length,
      restricted: restrictionUpdate?.kycRestrictedAt ? 1 : 0,
      cleared: restrictionUpdate && !restrictionUpdate.kycRestrictedAt ? 1 : 0,
    };
  }

  async function run(now: Date = new Date()) {
    let cursor: string | undefined;
    const totals = { vendors: 0, expired: 0, expiryUnknown: 0, reminders: 0, restricted: 0, cleared: 0 };

    for (;;) {
      const vendors: SweepVendor[] = await db.vendor.findMany({
        where: cursor ? { id: { gt: cursor } } : undefined,
        orderBy: { id: "asc" },
        take: config.batchSize,
        select: {
          id: true,
          accountType: true,
          vatRegistered: true,
          kycRestrictedAt: true,
          documents: {
            select: { id: true, type: true, verificationStatus: true, expiresAt: true, createdAt: true },
          },
        },
      });
      if (!vendors.length) break;

      // The column is `verificationStatus`; the KYC rules speak in `status`.
      const mapped: SweepVendor[] = vendors.map((vendor) => ({
        ...vendor,
        documents: vendor.documents.map((doc) => ({
          ...doc,
          status: (doc as unknown as { verificationStatus: string }).verificationStatus,
        })),
      }));

      for (const vendor of mapped) {
        try {
          const result = await sweepVendor(vendor, now);
          totals.vendors += 1;
          totals.expired += result.expired;
          totals.expiryUnknown += result.expiryUnknown;
          totals.reminders += result.reminders;
          totals.restricted += result.restricted;
          totals.cleared += result.cleared;
        } catch (err) {
          logger.error(`[vendor-performance] kyc sweep failed for ${vendor.id}`, err);
        }
      }

      cursor = vendors[vendors.length - 1].id;
      if (vendors.length < config.batchSize) break;
    }

    logger.info(
      `[vendor-performance] kyc sweep: ${totals.vendors} vendor(s), ` +
        `${totals.expired} expired, ${totals.expiryUnknown} unknown, ` +
        `${totals.reminders} reminder(s), ${totals.restricted} restricted, ${totals.cleared} cleared`,
    );
    return totals;
  }

  return { run, sweepVendor };
}

export const kycSweepService = createKycSweepService();
