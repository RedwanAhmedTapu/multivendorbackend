// src/modules/vendor-performance/performance.read.service.ts
//
// Phase 2: read APIs serve the stored snapshot, never a live aggregate. A
// vendor without a snapshot gets null — the UI must show "no data yet", not
// zeros. Admin lists read the newest snapshot day and join the vendor row.

import { prisma } from "../../config/prisma.ts";
import {
  averageGroupScores,
  coverageHistogram,
  type DistributionSnapshotRow,
} from "./distribution.ts";
import type { ChecklistAction, LocalizedText } from "./scoring.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PerformanceDb = any;

export interface AdminListOptions {
  page: number;
  limit: number;
  search?: string;
  grade?: string;
  kycStatus?: string;
  /** Whitelisted server-side ordering (Phase 4). */
  sort?: string;
}

const LIST_ORDER: Record<string, Record<string, unknown>> = {
  vendor: { vendorId: "asc" },
  score_desc: { overallScore: { sort: "desc", nulls: "last" } },
  score_asc: { overallScore: { sort: "asc", nulls: "last" } },
  coverage_desc: { coveragePct: { sort: "desc", nulls: "last" } },
  coverage_asc: { coveragePct: { sort: "asc", nulls: "last" } },
};

/**
 * Phase 3.5: checklist messages are `{ en, bn }`. Rows written before that
 * change carried a plain string, so normalise both shapes on read.
 */
export function normalizeChecklist(value: unknown): ChecklistAction[] | null {
  if (!Array.isArray(value)) return null;
  const actions: ChecklistAction[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const action = entry as Record<string, unknown>;
    const rawMessage = action.message;
    let message: LocalizedText;
    if (rawMessage && typeof rawMessage === "object") {
      const localized = rawMessage as Record<string, unknown>;
      const en = String(localized.en ?? "");
      message = { en, bn: String(localized.bn ?? en) };
    } else {
      const text = String(rawMessage ?? "");
      message = { en: text, bn: text };
    }
    actions.push({
      code: String(action.code ?? ""),
      message,
      impact: Number(action.impact ?? 0),
    });
  }
  return actions;
}

export function snapshotToView(row: Record<string, any>) {
  return {
    vendorId: row.vendorId,
    day: row.day,
    periodDays: row.periodDays,
    configVersion: row.configVersion ?? null,
    metrics: {
      orderCount: row.orderCount,
      acceptRate: row.acceptRate,
      medianAcceptMinutes: row.medianAcceptMinutes,
      onTimeDispatchRate: row.onTimeDispatchRate,
      avgDispatchDelayHours: row.avgDispatchDelayHours,
      vendorCancelRate: row.vendorCancelRate,
      vendorFaultCancelRate: row.vendorFaultCancelRate ?? null,
      qualifiedProductCount: row.qualifiedProductCount,
      avgCompletenessPct: row.avgCompletenessPct,
      grossRevenue: row.grossRevenue != null ? Number(row.grossRevenue) : null,
      revenueGrowthPct: row.revenueGrowthPct,
      repeatBuyerRate: row.repeatBuyerRate,
      avgRating: row.avgRating,
      returnRate: row.returnRate,
      refundRate: row.refundRate,
      kycValidWeightPct: row.kycValidWeightPct,
      kycStatus: row.kycStatus,
      lastLoginAt: row.lastLoginAt,
      activeDays30: row.activeDays30,
    },
    score: {
      overallScore: row.overallScore,
      grade: row.grade,
      coveragePct: row.coveragePct,
      groupScores: row.groupScores ?? null,
      flags: row.flags ?? null,
    },
    sampleSizes: row.sampleSizes ?? null,
    checklist: normalizeChecklist(row.checklist),
  };
}

export function createVendorPerformanceReadService(deps: { db?: PerformanceDb } = {}) {
  const db: PerformanceDb = deps.db ?? prisma;

  async function getVendorSnapshot(vendorId: string) {
    const row = await db.vendorPerformanceSnapshot.findFirst({
      where: { vendorId },
      orderBy: { day: "desc" },
    });
    return row ? snapshotToView(row) : null;
  }

  async function listAdmin(options: AdminListOptions) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 20));

    // Two newest days: rows come from the latest, the trend arrow from the one
    // before it. DISTINCT on day keeps this correct when a day is missing.
    const recent: { day: Date }[] = await db.vendorPerformanceSnapshot.findMany({
      distinct: ["day"],
      orderBy: { day: "desc" },
      take: 2,
      select: { day: true },
    });
    if (!recent.length) {
      return { day: null, items: [], page, limit, total: 0, totalPages: 0 };
    }
    const day = recent[0].day;
    const previousDay = recent[1]?.day ?? null;

    const where: Record<string, unknown> = { day };
    if (options.grade) where.grade = options.grade;
    if (options.kycStatus) where.kycStatus = options.kycStatus;
    if (options.search) {
      where.vendor = { storeName: { contains: options.search, mode: "insensitive" } };
    }

    const [total, rows] = await Promise.all([
      db.vendorPerformanceSnapshot.count({ where }),
      db.vendorPerformanceSnapshot.findMany({
        where,
        include: {
          vendor: {
            select: { id: true, storeName: true, avatar: true, status: true, vatRegistered: true },
          },
        },
        orderBy: LIST_ORDER[options.sort ?? "vendor"] ?? LIST_ORDER.vendor,
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    let previousByVendor = new Map<
      string,
      { overallScore: number | null; grade: string | null }
    >();
    if (previousDay && rows.length) {
      const previousRows: {
        vendorId: string;
        overallScore: number | null;
        grade: string | null;
      }[] = await db.vendorPerformanceSnapshot.findMany({
        where: { day: previousDay, vendorId: { in: rows.map((row: { vendorId: string }) => row.vendorId) } },
        select: { vendorId: true, overallScore: true, grade: true },
      });
      previousByVendor = new Map(
        previousRows.map((row) => [
          row.vendorId,
          { overallScore: row.overallScore ?? null, grade: row.grade ?? null },
        ]),
      );
    }

    return {
      day,
      previousDay,
      items: rows.map((row: Record<string, any>) => {
        const previous = previousByVendor.get(row.vendorId);
        return {
          vendor: row.vendor,
          previous: previous
            ? { day: previousDay, overallScore: previous.overallScore, grade: previous.grade }
            : null,
          ...snapshotToView(row),
        };
      }),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async function getDistribution() {
    const latest = await db.vendorPerformanceSnapshot.findFirst({
      orderBy: { day: "desc" },
      select: { day: true },
    });
    if (!latest) {
      return {
        day: null,
        total: 0,
        averageScore: null,
        scoredVendors: 0,
        needsAttention: 0,
        grades: [] as { grade: string; count: number }[],
        coverage: coverageHistogram([]),
        groupAverages: averageGroupScores([]),
      };
    }

    const rows: (DistributionSnapshotRow & {
      overallScore?: number | null;
      grade?: string | null;
    })[] = await db.vendorPerformanceSnapshot.findMany({
      where: { day: latest.day },
      select: { coveragePct: true, groupScores: true, overallScore: true, grade: true },
    });

    const gradeRows: { grade: string; _count: { _all: number } }[] =
      await db.vendorPerformanceSnapshot.groupBy({
        by: ["grade"],
        where: { day: latest.day },
        _count: { _all: true },
      });

    const grades = gradeRows
      .map((row) => ({ grade: row.grade, count: row._count?._all ?? 0 }))
      .sort((a, b) => b.count - a.count || a.grade.localeCompare(b.grade));

    const scored = rows.filter((row) => typeof row.overallScore === "number");
    const averageScore = scored.length
      ? Math.round(
          (scored.reduce((sum, row) => sum + (row.overallScore as number), 0) / scored.length) * 10,
        ) / 10
      : null;
    const needsAttention = rows.filter(
      (row) => row.grade === "AT_RISK" || row.grade === "NOT_ENOUGH_DATA",
    ).length;

    return {
      day: latest.day,
      total: rows.length,
      averageScore,
      scoredVendors: scored.length,
      needsAttention,
      grades,
      coverage: coverageHistogram(rows),
      groupAverages: averageGroupScores(rows),
    };
  }

  return { getVendorSnapshot, listAdmin, getDistribution };
}

export const vendorPerformanceReadService = createVendorPerformanceReadService();
