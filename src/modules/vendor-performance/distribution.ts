// src/modules/vendor-performance/distribution.ts
//
// Phase 3.5: pure aggregation helpers for the admin distribution view. The
// service loads the newest snapshot day and these functions summarise it so
// thresholds can be tuned without a SQL query per bucket.

export interface DistributionSnapshotRow {
  coveragePct: number | null;
  groupScores: Record<string, number | null> | null;
}

export interface CoverageBucket {
  /** Inclusive lower bound. */
  min: number;
  /** Upper bound (exclusive except for the final bucket, which includes 100). */
  max: number;
  count: number;
}

export interface CoverageHistogram {
  buckets: CoverageBucket[];
  /** Snapshots with no coverage value (for example pre-score rows). */
  unknown: number;
}

/** Buckets coveragePct into equal-width ranges; 100 lands in the final one. */
export function coverageHistogram(
  rows: readonly DistributionSnapshotRow[],
  bucketSize = 20,
): CoverageHistogram {
  const size = Number.isFinite(bucketSize) && bucketSize > 0 ? bucketSize : 20;
  const bucketCount = Math.ceil(100 / size);
  const buckets: CoverageBucket[] = Array.from({ length: bucketCount }, (_, index) => ({
    min: index * size,
    max: Math.min(100, (index + 1) * size),
    count: 0,
  }));

  let unknown = 0;
  for (const row of rows) {
    const value = row.coveragePct;
    if (value === null || !Number.isFinite(value)) {
      unknown += 1;
      continue;
    }
    const clamped = Math.min(100, Math.max(0, value));
    const index = clamped >= 100 ? bucketCount - 1 : Math.floor(clamped / size);
    buckets[index].count += 1;
  }

  return { buckets, unknown };
}

export interface GroupScoreAverage {
  average: number;
  sampleSize: number;
}

/** Average of each non-null group score across the supplied snapshots. */
export function averageGroupScores(
  rows: readonly DistributionSnapshotRow[],
): Record<string, GroupScoreAverage> {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const row of rows) {
    if (!row.groupScores) continue;
    for (const [key, value] of Object.entries(row.groupScores)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const current = totals.get(key) ?? { sum: 0, count: 0 };
      current.sum += value;
      current.count += 1;
      totals.set(key, current);
    }
  }

  const result: Record<string, GroupScoreAverage> = {};
  for (const [key, { sum, count }] of totals) {
    result[key] = {
      average: Math.round((sum / count) * 10) / 10,
      sampleSize: count,
    };
  }
  return result;
}
