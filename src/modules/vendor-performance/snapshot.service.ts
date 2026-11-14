// src/modules/vendor-performance/snapshot.service.ts
//
// Phase 2: nightly per-vendor metrics snapshot. Every number comes from
// VendorOrder (and its children) — the master Order row is never read for
// metrics. The job is idempotent: re-running a day upserts the same row.
//
// Products are scanned to (a) score catalog completeness and (b) store that
// score on the product row, so the Phase 3 checklist can name weak products.

import { prisma } from "../../config/prisma.ts";
import {
  documentRequiresExpiry,
  vendorDocumentTypeConfig,
} from "../../constants/vendor-documents.ts";
import { productCompleteness, type ProductQualityInput } from "./catalog-quality.ts";
import {
  daysUntilExpiry,
  kycStatus,
  kycValidWeightPct,
  shouldRestrictKyc,
  type KycConfig,
} from "./kyc.ts";
import { addDays, dhakaDayKey, periodWindow } from "./metrics.ts";
import {
  DEFAULT_PERFORMANCE_CONFIG,
  PERFORMANCE_CONFIG_VERSION,
  type VendorPerformanceConfig,
} from "./performance.config.ts";
import {
  DEFAULT_SCORE_CONFIG,
  loadActiveScoreConfig,
  type ScoreConfig,
} from "./scoring.config.ts";
import { buildImprovementChecklist, computeVendorScore, type ChecklistContext } from "./scoring.ts";
import { assembleSnapshotMetrics, type RawVendorMetrics } from "./snapshot.ts";

export interface SnapshotLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SnapshotDb = any;

export interface SnapshotServiceDeps {
  db?: SnapshotDb;
  config?: VendorPerformanceConfig;
  logger?: SnapshotLogger;
}

interface VendorRow {
  id: string;
  accountType: string;
  vatRegistered: boolean;
}

/** Facts the score and the checklist need that are not snapshot columns. */
interface SnapshotExtras {
  kycExpiredPastGrace: boolean;
  checklist: ChecklistContext;
}

interface CollectedSnapshot {
  raw: RawVendorMetrics;
  extras: SnapshotExtras;
  productScores: ProductScore[];
}

export interface RunOneOptions {
  /** Defaults to true: an admin preview never writes unless asked to. */
  dryRun?: boolean;
}

interface ProductScore {
  id: string;
  score: number;
  stored: number | null;
}

interface ComputedSnapshot {
  vendorId: string;
  day: Date;
  fields: Record<string, unknown>;
  productScores: ProductScore[];
}

const inPeriod = (start: Date, end: Date) => ({ gte: start, lt: end });

export function createSnapshotService(deps: SnapshotServiceDeps = {}) {
  const db: SnapshotDb = deps.db ?? prisma;
  const config = deps.config ?? DEFAULT_PERFORMANCE_CONFIG;
  const logger = deps.logger ?? console;
  const kycConfig: KycConfig = {
    graceDays: config.kycGraceDays,
    noticeWindows: config.expiryNoticeWindows,
  };

  async function collect(vendor: VendorRow, now: Date): Promise<CollectedSnapshot> {
    const window = periodWindow(now, config.periodDays);
    const current = inPeriod(window.start, window.end);
    const previous = inPeriod(window.previousStart, window.previousEnd);
    const base = { vendorId: vendor.id };

    const [
      received,
      accepted,
      cancelledBeforeAccept,
      acceptRows,
      dispatchRows,
      vendorFaultCancelled,
      deliveredCount,
      returnRows,
      refundCount,
      products,
      grossAgg,
      previousGrossAgg,
      previousDelivered,
      buyerRows,
      reviewRows,
      documentRows,
      user,
    ] = await Promise.all([
      db.vendorOrder.count({ where: { ...base, createdAt: current } }),
      db.vendorOrder.count({ where: { ...base, createdAt: current, acceptedAt: { not: null } } }),
      db.vendorOrder.count({
        where: {
          ...base,
          createdAt: current,
          status: "CANCELLED",
          cancelledByType: "CUSTOMER",
          acceptedAt: null,
        },
      }),
      db.vendorOrder.findMany({
        where: { ...base, createdAt: current, acceptedAt: { not: null } },
        select: { createdAt: true, acceptedAt: true },
      }),
      db.vendorOrder.findMany({
        where: {
          ...base,
          createdAt: current,
          shippedAt: { not: null },
          promisedDispatchAt: { not: null },
        },
        select: { shippedAt: true, promisedDispatchAt: true },
      }),
      // No vendor-initiated cancel endpoint exists yet, so the only reliable
      // vendor-fault signal is the admin reason category.
      db.vendorOrder.count({
        where: {
          ...base,
          createdAt: current,
          status: "CANCELLED",
          cancelledByType: "ADMIN",
          OR: [
            { cancelReason: { startsWith: "VENDOR_UNABLE" } },
            { cancelReason: { startsWith: "OUT_OF_STOCK" } },
          ],
        },
      }),
      db.vendorOrder.count({ where: { ...base, status: "DELIVERED", deliveredAt: current } }),
      db.vendorReturn.findMany({
        where: { vendorId: vendor.id, createdAt: current, status: "CONFIRMED" },
        select: { refund: { select: { status: true } } },
      }),
      db.refundRecord.count({
        where: {
          vendorId: vendor.id,
          initiatedAt: current,
          status: { notIn: ["REJECTED", "FAILED"] },
        },
      }),
      db.product.findMany({
        where: { vendorId: vendor.id, approvalStatus: "ACTIVE", isDeleted: false },
        select: {
          id: true,
          description: true,
          categoryId: true,
          completenessScore: true,
          images: { select: { id: true } },
          variants: {
            select: {
              price: true,
              stock: true,
              images: { select: { id: true } },
            },
          },
        },
      }),
      db.vendorOrder.aggregate({
        where: { ...base, status: "DELIVERED", deliveredAt: current },
        _sum: { subtotal: true },
      }),
      db.vendorOrder.aggregate({
        where: { ...base, status: "DELIVERED", deliveredAt: previous },
        _sum: { subtotal: true },
      }),
      db.vendorOrder.count({ where: { ...base, status: "DELIVERED", deliveredAt: previous } }),
      db.vendorOrder.findMany({
        where: { ...base, status: "DELIVERED", deliveredAt: current },
        select: { order: { select: { userId: true } } },
      }),
      db.review.findMany({
        where: { product: { vendorId: vendor.id }, status: "PUBLISHED", createdAt: current },
        select: { rating: true },
      }),
      db.vendorDocument.findMany({
        where: { vendorId: vendor.id },
        select: { type: true, verificationStatus: true, expiresAt: true, createdAt: true },
      }),
      db.user.findUnique({ where: { vendorId: vendor.id }, select: { id: true } }),
    ]);

    // The column is `verificationStatus`; the KYC helpers speak in `status`.
    const documents = documentRows.map(
      (doc: {
        type: string;
        verificationStatus: string;
        expiresAt: Date | null;
        createdAt: Date;
      }) => ({ ...doc, status: doc.verificationStatus }),
    );

    let lastLoginAt: Date | null = null;
    let loginDayKeys: string[] = [];
    if (user?.id) {
      lastLoginAt =
        (
          await db.loginHistory.findFirst({
            where: { userId: user.id, success: true },
            orderBy: { loginAt: "desc" },
            select: { loginAt: true },
          })
        )?.loginAt ?? null;
      const loginRows: { loginAt: Date }[] = await db.loginHistory.findMany({
        where: { userId: user.id, success: true, loginAt: { gte: addDays(window.day, -29) } },
        select: { loginAt: true },
      });
      loginDayKeys = loginRows.map((row) => dhakaDayKey(row.loginAt));
    }

    const productInputs: ProductQualityInput[] = products.map(
      (product: {
        description: string | null;
        categoryId: string | null;
        images: unknown[];
        variants: { price: unknown; stock: number; images: unknown[] }[];
      }) => ({
        isActive: true,
        isDeleted: false,
        imageCount:
          product.images.length +
          product.variants.reduce((sum: number, variant) => sum + variant.images.length, 0),
        description: product.description,
        hasPositivePrice: product.variants.some((variant) => Number(variant.price) > 0),
        hasStock: product.variants.some((variant) => variant.stock > 0),
        hasCategory: Boolean(product.categoryId),
      }),
    );

    // The score is job output; a dry run returns these rows without writing.
    const productScores = products.map(
      (product: { id: string; completenessScore: number | null }, index: number) => ({
        id: product.id,
        score: productCompleteness(productInputs[index], config).completenessScore,
        stored: product.completenessScore,
      }),
    );

    const ctx = {
      accountType: vendor.accountType,
      vatRegistered: vendor.vatRegistered,
    };

    const expiringSoonDays = Math.max(...config.expiryNoticeWindows, 0);
    const seenDocumentLabels = new Set<string>();
    const expiringDocuments = documents
      .filter(
        (doc: { type: string; status: string; expiresAt: Date | null }) =>
          documentRequiresExpiry(doc.type) &&
          doc.expiresAt instanceof Date &&
          (doc.status === "APPROVED" || doc.status === "EXPIRY_UNKNOWN"),
      )
      .map((doc: { type: string; expiresAt: Date }) => ({
        label: vendorDocumentTypeConfig(doc.type)?.label ?? doc.type,
        daysLeft: daysUntilExpiry(doc.expiresAt, now),
      }))
      .filter((doc: { daysLeft: number }) => doc.daysLeft >= 0 && doc.daysLeft <= expiringSoonDays)
      .sort((a: { daysLeft: number }, b: { daysLeft: number }) => a.daysLeft - b.daysLeft)
      .filter((doc: { label: string }) => {
        if (seenDocumentLabels.has(doc.label)) return false;
        seenDocumentLabels.add(doc.label);
        return true;
      });

    return {
      raw: {
        received,
        accepted,
        cancelledBeforeAccept,
        acceptMinutes: acceptRows.map(
          (row: { createdAt: Date; acceptedAt: Date }) =>
            (row.acceptedAt.getTime() - row.createdAt.getTime()) / 60000,
        ),
        dispatch: dispatchRows.map(
          (row: { shippedAt: Date; promisedDispatchAt: Date }) => ({
            shippedAt: row.shippedAt,
            promisedAt: row.promisedDispatchAt,
          }),
        ),
        vendorFaultCancelled,
        returnCount: returnRows.filter(
          (row: { refund: { status: string } | null }) =>
            !row.refund || !["REJECTED", "FAILED"].includes(row.refund.status),
        ).length,
        delivered: deliveredCount,
        refundCount,
        products: productInputs,
        grossRevenue: grossAgg?._sum?.subtotal != null ? Number(grossAgg._sum.subtotal) : null,
        previousGrossRevenue:
          previousGrossAgg?._sum?.subtotal != null ? Number(previousGrossAgg._sum.subtotal) : null,
        previousDelivered,
        orderBuyerIds: buyerRows
          .map((row: { order: { userId: string } | null }) => row.order?.userId)
          .filter((id: string | undefined): id is string => Boolean(id)),
        ratings: reviewRows.map((row: { rating: number }) => row.rating),
        kycValidWeightPct: kycValidWeightPct(documents, ctx, now, kycConfig),
        kycStatus: kycStatus(documents, ctx, now, kycConfig),
        lastLoginAt,
        loginDayKeys,
      },
      extras: {
        kycExpiredPastGrace: shouldRestrictKyc(documents, ctx, now, kycConfig),
        checklist: {
          productsMissingImages: productInputs.filter(
            (product) => product.imageCount < config.productMinImages,
          ).length,
          productsMissingDescription: productInputs.filter(
            (product) =>
              (product.description?.trim().length ?? 0) < config.productMinDescriptionChars,
          ).length,
          expiringDocuments,
          kycStatus: kycStatus(documents, ctx, now, kycConfig),
        },
      },
      productScores,
    };
  }

  async function computeSnapshot(
    vendor: VendorRow,
    now: Date,
    scoreConfig: ScoreConfig,
  ): Promise<ComputedSnapshot> {
    const window = periodWindow(now, config.periodDays);
    const { raw, extras, productScores } = await collect(vendor, now);
    const metrics = assembleSnapshotMetrics(raw, config);

    const scoreContext = {
      evaluatedAt: now,
      minimumOrderSample: config.minOrderSample,
      kycExpiredPastGrace: extras.kycExpiredPastGrace,
    };
    const score = computeVendorScore(metrics, scoreContext, scoreConfig);
    const checklist = buildImprovementChecklist(
      metrics,
      scoreContext,
      extras.checklist,
      scoreConfig,
    );

    return {
      vendorId: vendor.id,
      day: window.dayDate,
      productScores,
      fields: {
        periodDays: config.periodDays,
        configVersion: `${PERFORMANCE_CONFIG_VERSION}+${scoreConfig.version}`,
        ...metrics,
        overallScore: score.overallScore,
        grade: score.grade,
        coveragePct: score.coveragePct,
        groupScores: score.groupScores,
        flags: score.flags,
        checklist,
      },
    };
  }

  async function persistSnapshot(computed: ComputedSnapshot) {
    for (const product of computed.productScores) {
      if (product.stored !== product.score) {
        await db.product.update({
          where: { id: product.id },
          data: { completenessScore: product.score },
        });
      }
    }

    await db.vendorPerformanceSnapshot.upsert({
      where: { vendorId_day: { vendorId: computed.vendorId, day: computed.day } },
      create: {
        vendorId: computed.vendorId,
        day: computed.day,
        ...computed.fields,
      },
      update: computed.fields,
    });
  }

  async function snapshotVendor(
    vendor: VendorRow,
    now: Date,
    scoreConfig: ScoreConfig = DEFAULT_SCORE_CONFIG,
  ) {
    const computed = await computeSnapshot(vendor, now, scoreConfig);
    await persistSnapshot(computed);
    return computed;
  }

  /**
   * Compute one vendor's snapshot. `runOne` is what the admin manual trigger
   * calls; with dryRun (the default) nothing is written — products and the
   * snapshot row are only previewed.
   */
  async function runOne(vendorId: string, options: RunOneOptions = {}, now: Date = new Date()) {
    const dryRun = options.dryRun !== false;
    const vendor: VendorRow | null = await db.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, accountType: true, vatRegistered: true },
    });
    if (!vendor) {
      throw Object.assign(new Error("Vendor not found"), { statusCode: 404 });
    }

    const scoreConfig = await loadActiveScoreConfig(db);
    const computed = await computeSnapshot(vendor, now, scoreConfig);
    if (!dryRun) await persistSnapshot(computed);

    return {
      dryRun,
      vendorId: computed.vendorId,
      day: computed.day,
      snapshot: computed.fields,
      productCompleteness: computed.productScores.map((product) => ({
        productId: product.id,
        completenessScore: product.score,
        current: product.stored,
        written: !dryRun && product.stored !== product.score,
      })),
    };
  }

  /** Dry-run lookup used by the admin preview endpoint. */
  const previewVendor = (vendorId: string, now: Date = new Date()) =>
    runOne(vendorId, { dryRun: true }, now);

  async function run(now: Date = new Date()) {
    const scoreConfig = await loadActiveScoreConfig(db);
    let cursor: string | undefined;
    let processed = 0;
    let failed = 0;

    for (;;) {
      const vendors: VendorRow[] = await db.vendor.findMany({
        where: cursor ? { id: { gt: cursor } } : undefined,
        orderBy: { id: "asc" },
        take: config.batchSize,
        select: { id: true, accountType: true, vatRegistered: true },
      });
      if (!vendors.length) break;

      for (const vendor of vendors) {
        try {
          await snapshotVendor(vendor, now, scoreConfig);
          processed += 1;
        } catch (err) {
          failed += 1;
          logger.error(`[vendor-performance] snapshot failed for ${vendor.id}`, err);
        }
      }

      cursor = vendors[vendors.length - 1].id;
      if (vendors.length < config.batchSize) break;
    }

    logger.info(`[vendor-performance] snapshot: ${processed} vendor(s), ${failed} failed`);
    return { processed, failed };
  }

  return { run, snapshotVendor, runOne, previewVendor };
}

export const snapshotService = createSnapshotService();
