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

  /**
   * Latest snapshot day per vendor (plus each vendor's previous day for the
   * trend arrow). Vendors whose newest row is older than the global newest
   * day must still appear — filtering on one shared `day` hid them entirely.
   */
  async function latestDaysByVendor() {
    const pairs: { vendorId: string; day: Date }[] =
      await db.vendorPerformanceSnapshot.findMany({
        select: { vendorId: true, day: true },
        orderBy: [{ vendorId: "asc" }, { day: "desc" }],
      });
    const byVendor = new Map<string, { latest: Date; previous: Date | null }>();
    const globalDays = new Set<number>();
    for (const pair of pairs) {
      globalDays.add(pair.day.getTime());
      const current = byVendor.get(pair.vendorId);
      if (!current) {
        byVendor.set(pair.vendorId, { latest: pair.day, previous: null });
      } else if (!current.previous) {
        current.previous = pair.day;
      }
    }
    const sortedGlobal = [...globalDays].sort((a, b) => b - a);
    return {
      byVendor,
      latestDay: sortedGlobal.length ? new Date(sortedGlobal[0]) : null,
      previousGlobalDay: sortedGlobal.length > 1 ? new Date(sortedGlobal[1]) : null,
    };
  }

  const num = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;

  /** Nulls always sort last, whichever direction. */
  function cmpNum(a: unknown, b: unknown, dir: 1 | -1): number {
    const x = num(a);
    const y = num(b);
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (x - y) * dir;
  }

  function sortItems(rows: Record<string, any>[], sort: string | undefined) {
    const key = sort ?? "vendor";
    const sorted = [...rows];
    switch (key) {
      case "score_desc":
        sorted.sort((a, b) => cmpNum(a.overallScore, b.overallScore, -1));
        break;
      case "score_asc":
        sorted.sort((a, b) => cmpNum(a.overallScore, b.overallScore, 1));
        break;
      case "coverage_desc":
        sorted.sort((a, b) => cmpNum(a.coveragePct, b.coveragePct, -1));
        break;
      case "coverage_asc":
        sorted.sort((a, b) => cmpNum(a.coveragePct, b.coveragePct, 1));
        break;
      default:
        sorted.sort((a, b) =>
          String(a.vendor?.storeName ?? "").localeCompare(String(b.vendor?.storeName ?? "")),
        );
    }
    return sorted;
  }

  async function listAdmin(options: AdminListOptions) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 20));

    const { byVendor, latestDay, previousGlobalDay } = await latestDaysByVendor();
    if (!byVendor.size) {
      return { day: null, previousDay: null, items: [], page, limit, total: 0, totalPages: 0 };
    }

    const latestRows: Record<string, any>[] = await db.vendorPerformanceSnapshot.findMany({
      where: {
        OR: [...byVendor.entries()].map(([vendorId, days]) => ({
          vendorId,
          day: days.latest,
        })),
      },
      include: {
        vendor: {
          select: { id: true, storeName: true, avatar: true, status: true, vatRegistered: true },
        },
      },
    });

    let filtered = latestRows.filter((row) => row.vendor);
    if (options.grade) filtered = filtered.filter((row) => row.grade === options.grade);
    if (options.kycStatus) filtered = filtered.filter((row) => row.kycStatus === options.kycStatus);
    if (options.search) {
      const needle = options.search.toLowerCase();
      filtered = filtered.filter((row) =>
        String(row.vendor?.storeName ?? "").toLowerCase().includes(needle),
      );
    }

    const sorted = sortItems(filtered, options.sort);
    const total = sorted.length;
    const pageRows = sorted.slice((page - 1) * limit, page * limit);

    const previousPairs = pageRows
      .map((row) => {
        const days = byVendor.get(row.vendorId);
        return days?.previous ? { vendorId: row.vendorId, day: days.previous } : null;
      })
      .filter((pair): pair is { vendorId: string; day: Date } => pair !== null);

    const previousRows: {
      vendorId: string;
      day: Date;
      overallScore: number | null;
      grade: string | null;
    }[] = previousPairs.length
      ? await db.vendorPerformanceSnapshot.findMany({
          where: { OR: previousPairs },
          select: { vendorId: true, day: true, overallScore: true, grade: true },
        })
      : [];
    const previousByVendor = new Map(
      previousRows.map((row) => [
        row.vendorId,
        { day: row.day, overallScore: row.overallScore ?? null, grade: row.grade ?? null },
      ]),
    );

    return {
      day: latestDay,
      previousDay: previousGlobalDay,
      items: pageRows.map((row) => {
        const previous = previousByVendor.get(row.vendorId);
        return {
          vendor: row.vendor,
          previous: previous
            ? { day: previous.day, overallScore: previous.overallScore, grade: previous.grade }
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
    const { byVendor, latestDay } = await latestDaysByVendor();
    if (!byVendor.size) {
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
      where: {
        OR: [...byVendor.entries()].map(([vendorId, days]) => ({
          vendorId,
          day: days.latest,
        })),
      },
      select: { coveragePct: true, groupScores: true, overallScore: true, grade: true },
    });

    const gradeCounts = new Map<string, number>();
    for (const row of rows) {
      const grade = String(row.grade ?? "");
      gradeCounts.set(grade, (gradeCounts.get(grade) ?? 0) + 1);
    }
    const grades = [...gradeCounts.entries()]
      .map(([grade, count]) => ({ grade, count }))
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
      day: latestDay,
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
