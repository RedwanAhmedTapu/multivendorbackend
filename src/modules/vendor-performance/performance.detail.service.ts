// src/modules/vendor-performance/performance.detail.service.ts
//
// Phase 4: per-vendor admin reads that the scoreboard drawer needs. These are
// read-only and computed from the same rules as the nightly snapshot, so the
// UI never invents a number: completeness comes from catalog-quality.ts and
// KYC states from kyc.ts.

import { prisma } from "../../config/prisma.ts";
import { buildCatalogView, type CatalogProductInput } from "./catalog-insights.ts";
import { buildVendorKycView, type VendorKycDocumentInput } from "./kyc-view.ts";
import type { KycConfig } from "./kyc.ts";
import {
  DEFAULT_PERFORMANCE_CONFIG,
  type VendorPerformanceConfig,
} from "./performance.config.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DetailDb = any;

export interface DetailServiceDeps {
  db?: DetailDb;
  config?: VendorPerformanceConfig;
  now?: () => Date;
}

const HTTP = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

export function createVendorPerformanceDetailService(deps: DetailServiceDeps = {}) {
  const db: DetailDb = deps.db ?? prisma;
  const config = deps.config ?? DEFAULT_PERFORMANCE_CONFIG;
  const now = deps.now ?? (() => new Date());
  const kycConfig: KycConfig = {
    graceDays: config.kycGraceDays,
    noticeWindows: config.expiryNoticeWindows,
  };

  async function getHistory(vendorId: string, days = 24) {
    if (!vendorId) throw HTTP(400, "vendorId is required");
    const limit = Math.min(90, Math.max(1, Number.isFinite(days) ? Math.trunc(days) : 24));

    const rows: Record<string, any>[] = await db.vendorPerformanceSnapshot.findMany({
      where: { vendorId },
      orderBy: { day: "desc" },
      take: limit,
      select: {
        day: true,
        overallScore: true,
        grade: true,
        coveragePct: true,
        configVersion: true,
        orderCount: true,
        acceptRate: true,
        onTimeDispatchRate: true,
        vendorFaultCancelRate: true,
        grossRevenue: true,
      },
    });

    return {
      vendorId,
      days: rows.reverse().map((row) => ({
        day: row.day,
        overallScore: row.overallScore ?? null,
        grade: row.grade ?? null,
        coveragePct: row.coveragePct ?? null,
        configVersion: row.configVersion ?? null,
        orderCount: row.orderCount ?? null,
        acceptRate: row.acceptRate ?? null,
        onTimeDispatchRate: row.onTimeDispatchRate ?? null,
        vendorFaultCancelRate: row.vendorFaultCancelRate ?? null,
        grossRevenue: row.grossRevenue != null ? Number(row.grossRevenue) : null,
      })),
    };
  }

  async function getCatalog(vendorId: string, limit = 50) {
    if (!vendorId) throw HTTP(400, "vendorId is required");
    const safeLimit = Math.min(200, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 50));

    const products: {
      id: string;
      name: string;
      description: string | null;
      categoryId: string | null;
      images: unknown[];
      variants: { price: unknown; stock: number; images: unknown[] }[];
    }[] = await db.product.findMany({
      where: { vendorId, approvalStatus: "ACTIVE", isDeleted: false },
      select: {
        id: true,
        name: true,
        description: true,
        categoryId: true,
        images: { select: { id: true } },
        variants: {
          select: { price: true, stock: true, images: { select: { id: true } } },
        },
      },
    });

    const inputs: CatalogProductInput[] = products.map((product) => ({
      id: product.id,
      name: product.name,
      isActive: true,
      isDeleted: false,
      imageCount:
        product.images.length +
        product.variants.reduce((sum, variant) => sum + variant.images.length, 0),
      description: product.description,
      hasPositivePrice: product.variants.some((variant) => Number(variant.price) > 0),
      hasStock: product.variants.some((variant) => variant.stock > 0),
      hasCategory: Boolean(product.categoryId),
    }));

    return { vendorId, ...buildCatalogView(inputs, config, safeLimit) };
  }

  async function getKyc(vendorId: string) {
    if (!vendorId) throw HTTP(400, "vendorId is required");

    const vendor = await db.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, accountType: true, vatRegistered: true, kycRestrictedAt: true },
    });
    if (!vendor) throw HTTP(404, "Vendor not found");

    const documents: (VendorKycDocumentInput & {
      createdAt: Date;
      kycNotices?: { window: number; notifiedAt: Date }[];
    })[] = await db.vendorDocument.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      include: { kycNotices: { select: { window: true, notifiedAt: true } } },
    });

    const evaluatedAt = now();
    const view = buildVendorKycView(
      documents.map((document) => ({
        ...document,
        notices: document.kycNotices ?? [],
      })),
      { accountType: vendor.accountType, vatRegistered: vendor.vatRegistered },
      evaluatedAt,
      kycConfig,
    );

    return {
      vendorId,
      evaluatedAt,
      graceDays: config.kycGraceDays,
      restrictedAt: vendor.kycRestrictedAt ?? null,
      ...view,
    };
  }

  return { getHistory, getCatalog, getKyc };
}

export const vendorPerformanceDetailService = createVendorPerformanceDetailService();
