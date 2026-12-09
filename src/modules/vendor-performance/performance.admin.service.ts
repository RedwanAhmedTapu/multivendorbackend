// src/modules/vendor-performance/performance.admin.service.ts
//
// Phase 3.5 admin write surface:
//   • expiry-missing list + set-expiry (audited, idempotent)
//   • score config read / publish (one active row, old rows untouched)
//   • manual snapshot run (same Redis lock as the nightly job)
//
// Everything here is admin-only; the routes enforce that, the service never
// trusts a vendor id from the request body.

import { prisma } from "../../config/prisma.ts";
import {
  DOCUMENT_EXPIRY_REQUIRED_TYPES,
  vendorDocumentTypeConfig,
} from "../../constants/vendor-documents.ts";
import { daysUntilExpiry, documentState, STATE_RANK, type KycState } from "./kyc.ts";
import { planDocumentExpiry } from "./expiry.ts";
import { DEFAULT_PERFORMANCE_CONFIG } from "./performance.config.ts";
import { acquireSnapshotLock } from "./performance.lock.ts";
import { createSnapshotService } from "./snapshot.service.ts";
import {
  DEFAULT_SCORE_CONFIG,
  validateScoreConfig,
  type ScoreConfig,
} from "./scoring.config.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AdminDb = any;

export interface AdminActor {
  userId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AdminServiceDeps {
  db?: AdminDb;
  snapshot?: ReturnType<typeof createSnapshotService>;
}

const HTTP = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

const clampPaging = (page: number | undefined, limit: number | undefined) => {
  const safePage = Math.max(1, Number.isFinite(page) ? (page as number) : 1);
  const safeLimit = Math.min(100, Math.max(1, Number.isFinite(limit) ? (limit as number) : 20));
  return { page: safePage, limit: safeLimit };
};

export function createVendorPerformanceAdminService(deps: AdminServiceDeps = {}) {
  const db: AdminDb = deps.db ?? prisma;
  const snapshot = deps.snapshot ?? createSnapshotService({ db });

  async function listExpiryMissing(options: { page?: number; limit?: number } = {}) {
    const { page, limit } = clampPaging(options.page, options.limit);
    // Only verified documents can be missing an expiry: a PENDING/REJECTED
    // upload is not evidence of compliance either way.
    const where = {
      expiresAt: null,
      type: { in: [...DOCUMENT_EXPIRY_REQUIRED_TYPES] },
      verificationStatus: { in: ["APPROVED", "EXPIRY_UNKNOWN"] },
    };

    const [total, rows] = await Promise.all([
      db.vendorDocument.count({ where }),
      db.vendorDocument.findMany({
        where,
        include: {
          vendor: { select: { id: true, storeName: true, status: true } },
        },
        orderBy: [{ vendorId: "asc" }, { createdAt: "asc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      items: rows.map((row: Record<string, any>) => ({
        vendor: row.vendor,
        document: {
          id: row.id,
          type: row.type,
          typeLabel: vendorDocumentTypeConfig(row.type)?.label ?? row.type,
          status: row.verificationStatus,
          filePath: row.filePath,
          createdAt: row.createdAt,
          // VendorDocument has no verifiedAt column; updatedAt is the closest
          // audit-free proxy and is documented as an assumption.
          verifiedAt: row.updatedAt,
        },
      })),
    };
  }

  async function setDocumentExpiry(
    documentId: string,
    rawExpiresAt: unknown,
    actor: AdminActor = {},
  ) {
    if (!documentId) throw HTTP(400, "documentId is required");
    const document = await db.vendorDocument.findUnique({
      where: { id: documentId },
      select: {
        id: true,
        vendorId: true,
        type: true,
        verificationStatus: true,
        expiresAt: true,
      },
    });
    if (!document) throw HTTP(404, "Document not found");

    const plan = planDocumentExpiry(
      {
        id: document.id,
        type: document.type,
        status: document.verificationStatus,
        expiresAt: document.expiresAt,
      },
      rawExpiresAt,
    );

    if (!plan.changed) {
      // Idempotent re-send: same date already stored, nothing written.
      return {
        changed: false,
        revived: false,
        document: {
          id: document.id,
          type: document.type,
          expiresAt: document.expiresAt,
          status: document.verificationStatus,
        },
      };
    }

    const updated = await db.vendorDocument.update({
      where: { id: document.id },
      data: { expiresAt: plan.expiresAt, verificationStatus: plan.status },
      select: { id: true, type: true, expiresAt: true, verificationStatus: true, updatedAt: true },
    });

    await db.auditLog.create({
      data: {
        action: "VENDOR_DOCUMENT_EXPIRY_SET",
        entity: "VendorDocument",
        entityId: document.id,
        userId: actor.userId ?? null,
        ipAddress: actor.ipAddress ?? null,
        userAgent: actor.userAgent ?? null,
        oldData: {
          expiresAt: document.expiresAt,
          status: document.verificationStatus,
        },
        newData: {
          vendorId: document.vendorId,
          type: document.type,
          expiresAt: plan.expiresAt,
          status: plan.status,
          revived: plan.revived,
        },
      },
    });

    return {
      changed: true,
      revived: plan.revived,
      document: {
        id: updated.id,
        type: updated.type,
        expiresAt: updated.expiresAt,
        status: updated.verificationStatus,
      },
    };
  }

  async function getActiveConfig() {
    const row = await db.vendorPerformanceConfig.findFirst({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });
    if (!row) {
      return {
        source: "default" as const,
        version: DEFAULT_SCORE_CONFIG.version,
        config: DEFAULT_SCORE_CONFIG,
        defaults: DEFAULT_SCORE_CONFIG,
        note: null,
        createdAt: null,
      };
    }
    return {
      source: "database" as const,
      version: row.version,
      config: row.config as ScoreConfig,
      defaults: DEFAULT_SCORE_CONFIG,
      note: row.note ?? null,
      createdAt: row.createdAt ?? null,
    };
  }

  /**
   * Every published config version (old rows are kept) joined with the
   * audit-log entry that activated it, so the UI can show who/when.
   */
  async function listConfigHistory() {
    const rows: Record<string, any>[] = await db.vendorPerformanceConfig.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        version: true,
        isActive: true,
        note: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    const audits: Record<string, any>[] = rows.length
      ? await db.auditLog.findMany({
          where: {
            entity: "VendorPerformanceConfig",
            entityId: { in: rows.map((row) => row.id) },
          },
          orderBy: { createdAt: "desc" },
          select: { entityId: true, userId: true, action: true, createdAt: true },
        })
      : [];
    const auditByEntity = new Map<string, Record<string, any>>();
    for (const audit of audits) {
      if (!auditByEntity.has(audit.entityId)) auditByEntity.set(audit.entityId, audit);
    }
    return {
      items: rows.map((row) => {
        const audit = auditByEntity.get(row.id);
        return {
          id: row.id,
          version: row.version,
          isActive: row.isActive,
          note: row.note ?? null,
          createdAt: row.createdAt ?? null,
          updatedAt: row.updatedAt ?? null,
          publishedBy: audit?.userId ?? null,
          publishedAt: audit?.createdAt ?? row.createdAt ?? null,
        };
      }),
    };
  }

  async function publishConfig(
    input: { config?: unknown; note?: string | null },
    actor: AdminActor = {},
  ) {
    const validation = validateScoreConfig(input.config);
    if (!validation.valid || !validation.config) {
      throw Object.assign(HTTP(400, "Invalid score config"), {
        errors: validation.errors,
      });
    }
    const config = validation.config;

    const existing = await db.vendorPerformanceConfig.findFirst({
      where: { version: config.version },
      select: { id: true },
    });
    if (existing) {
      throw HTTP(409, `Score config version ${config.version} already exists`);
    }

    return db.$transaction(async (tx: AdminDb) => {
      // Old rows keep their data; only the active flag moves, so every snapshot
      // already written keeps pointing at the version that produced it.
      await tx.vendorPerformanceConfig.updateMany({
        where: { isActive: true },
        data: { isActive: false },
      });
      const created = await tx.vendorPerformanceConfig.create({
        data: {
          version: config.version,
          isActive: true,
          config,
          note: input.note ?? null,
        },
      });
      await tx.auditLog.create({
        data: {
          action: "VENDOR_PERFORMANCE_CONFIG_PUBLISHED",
          entity: "VendorPerformanceConfig",
          entityId: created.id,
          userId: actor.userId ?? null,
          ipAddress: actor.ipAddress ?? null,
          userAgent: actor.userAgent ?? null,
          newData: { version: config.version, note: input.note ?? null },
        },
      });
      return {
        id: created.id,
        version: created.version,
        isActive: created.isActive,
        config,
        note: created.note ?? null,
        createdAt: created.createdAt ?? null,
      };
    });
  }

  async function runSnapshot(vendorId: string, dryRun: boolean) {
    if (!vendorId) throw HTTP(400, "vendorId is required");
    // The manual run takes the SAME lock as the nightly job, so the two can
    // never overlap; a held lock is a 409, a missing Redis is a 503.
    const lock = await acquireSnapshotLock();
    if (!lock) throw HTTP(409, "A vendor performance run is already in progress");
    try {
      return await snapshot.runOne(vendorId, { dryRun });
    } finally {
      await lock.release();
    }
  }

  /**
   * Recalculate every vendor now (same code path as the nightly job, same
   * lock). Always writes — the UI confirms before calling.
   */
  async function runAllSnapshots() {
    const lock = await acquireSnapshotLock();
    if (!lock) throw HTTP(409, "A vendor performance run is already in progress");
    try {
      const result = await snapshot.run(new Date());
      return { dryRun: false as const, ...result };
    } finally {
      await lock.release();
    }
  }

  /**
   * KYC expiry queue: the best document per (vendor, expiry-bearing type),
   * with its computed state and days left. Covers APPROVED / EXPIRY_UNKNOWN /
   * EXPIRED rows — the post-approval lifecycle the sweep manages.
   */
  async function listKycQueue(options: { page?: number; limit?: number; state?: string } = {}) {
    const { page, limit } = clampPaging(options.page, options.limit);
    const now = new Date();
    const expiringSoonDays = Math.max(...DEFAULT_PERFORMANCE_CONFIG.expiryNoticeWindows, 0);

    const docs: Record<string, any>[] = await db.vendorDocument.findMany({
      where: {
        type: { in: [...DOCUMENT_EXPIRY_REQUIRED_TYPES] },
        verificationStatus: { in: ["APPROVED", "EXPIRY_UNKNOWN", "EXPIRED"] },
      },
      include: { vendor: { select: { id: true, storeName: true, status: true } } },
      orderBy: [{ vendorId: "asc" }, { createdAt: "asc" }],
    });

    // Best document per (vendor, type): highest state rank, newest on tie —
    // mirrors bestDocumentsByType in kyc.ts without duplicating its internals.
    const best = new Map<string, { doc: Record<string, any>; state: KycState }>();
    for (const doc of docs) {
      const state = documentState(
        { type: doc.type, status: doc.verificationStatus, expiresAt: doc.expiresAt },
        now,
        expiringSoonDays,
      );
      const key = `${doc.vendorId}:${doc.type}`;
      const current = best.get(key);
      const newer = (doc.createdAt?.getTime?.() ?? 0) >= (current?.doc.createdAt?.getTime?.() ?? 0);
      if (!current || STATE_RANK[state] > STATE_RANK[current.state] || (state === current.state && newer)) {
        best.set(key, { doc, state });
      }
    }

    const stateOrder: Record<string, number> = {
      EXPIRED: 0,
      EXPIRING_SOON: 1,
      EXPIRY_UNKNOWN: 2,
      VALID: 3,
      MISSING: 4,
      REJECTED: 5,
    };
    let items = [...best.values()].map(({ doc, state }) => ({
      vendor: doc.vendor,
      document: {
        id: doc.id,
        type: doc.type,
        typeLabel: vendorDocumentTypeConfig(doc.type)?.label ?? doc.type,
        status: doc.verificationStatus,
        expiresAt: doc.expiresAt ?? null,
        createdAt: doc.createdAt ?? null,
      },
      state,
      daysLeft: doc.expiresAt ? daysUntilExpiry(doc.expiresAt, now) : null,
    }));
    if (options.state) items = items.filter((item) => item.state === options.state);
    items.sort((a, b) => {
      const order = (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9);
      if (order !== 0) return order;
      const ad = a.daysLeft ?? Number.POSITIVE_INFINITY;
      const bd = b.daysLeft ?? Number.POSITIVE_INFINITY;
      if (ad !== bd) return ad - bd;
      return String(a.vendor?.storeName ?? "").localeCompare(String(b.vendor?.storeName ?? ""));
    });

    const total = items.length;
    return {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      items: items.slice((page - 1) * limit, page * limit),
    };
  }

  return {
    listExpiryMissing,
    setDocumentExpiry,
    getActiveConfig,
    listConfigHistory,
    publishConfig,
    runSnapshot,
    runAllSnapshots,
    listKycQueue,
  };
}

export const vendorPerformanceAdminService = createVendorPerformanceAdminService();
