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
import { planDocumentExpiry } from "./expiry.ts";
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
        note: null,
        createdAt: null,
      };
    }
    return {
      source: "database" as const,
      version: row.version,
      config: row.config as ScoreConfig,
      note: row.note ?? null,
      createdAt: row.createdAt ?? null,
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

  return {
    listExpiryMissing,
    setDocumentExpiry,
    getActiveConfig,
    publishConfig,
    runSnapshot,
  };
}

export const vendorPerformanceAdminService = createVendorPerformanceAdminService();
