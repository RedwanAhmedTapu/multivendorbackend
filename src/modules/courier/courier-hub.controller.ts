// src/modules/courier/courier-hub.controller.ts
//
// Admin surface for the Courier Integration Hub (Phase 1: provider
// capabilities, location sync, sync history, provider location inventory,
// data-quality report). Every handler is admin/employee guarded at the router.

import type { Response } from "express";
import type { AuthRequest } from "../../middlewares/auth.middleware.ts";
import { syncService } from "./sync/sync.service.ts";
import { connectionService } from "./connection/connection.service.ts";
import {
  getActiveEnvironment,
  evaluateProductionReadiness,
  switchActiveEnvironment,
  listActiveEnvironmentAudits,
  serverForcesSandbox,
} from "./active-environment.ts";
import { mappingService } from "./mapping/mapping.service.ts";
import { requireEnvironment } from "./environment.ts";
import { buildCourierWorkbook, buildPreviewWorkbook } from "./export/courier.export.ts";
import {
  listRateLimitViews,
  updateProviderRateLimitSettings,
} from "./rate-limit/rate-limit.service.ts";

const fail = (res: Response, error: any, fallback: string) => {
  const status = Number(error?.statusCode ?? 500);
  if (status >= 500) console.error(`[courier-hub] ${fallback}`, error);
  return res.status(status).json({
    success: false,
    code: error?.code ?? "COURIER_HUB_ERROR",
    message: error?.message ?? fallback,
    ...(Array.isArray(error?.checklist) ? { checklist: error.checklist } : {}),
  });
};

const actorOf = (req: AuthRequest): string | null =>
  (req.user as any)?.rawId ?? (req.user as any)?.id ?? null;

/** Audit actor for mapping writes: user id + request metadata. */
const mappingActor = (req: AuthRequest) => ({
  userId: actorOf(req),
  ipAddress: req.ip ?? null,
  userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
});

/** Send an .xlsx buffer with download headers. */
const sendWorkbook = (res: Response, buffer: Buffer, filename: string) => {
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(buffer);
};

export const CourierHubController = {
  async capabilities(_req: AuthRequest, res: Response) {
    return res.json({ success: true, data: syncService.capabilities() });
  },

  /** Read-only state. `activeEnvironment` is what the live system uses for
   *  quotes, booking and lookups; `reason` says why. */
  async serverInfo(_req: AuthRequest, res: Response) {
    const state = await getActiveEnvironment();
    return res.json({
      success: true,
      data: {
        activeEnvironment: state.environment,
        activeEnvironmentReason: state.reason,
        forcedByServer: state.forcedByServer,
        // Back-compat field for older clients; same value as activeEnvironment.
        bookingEnvironment: state.environment,
      },
    });
  },

  /** The Active environment card: resolved state, PRODUCTION readiness and a
   *  short audit trail. Read-only for EMPLOYEE. */
  async getActiveEnvironment(req: AuthRequest, res: Response) {
    try {
      const state = await getActiveEnvironment({ forceRefresh: true });
      const readiness = await evaluateProductionReadiness();
      const audits = await listActiveEnvironmentAudits(10);
      return res.json({
        success: true,
        data: {
          ...state,
          forcedByServer: serverForcesSandbox(),
          readiness,
          audits,
        },
      });
    } catch (error) {
      return fail(res, error, "Failed to load the courier active environment");
    }
  },

  /** ADMIN only (per-route). Switching to PRODUCTION needs the exact phrase
   *  and a passing readiness checklist; both directions are audited. */
  async updateActiveEnvironment(req: AuthRequest, res: Response) {
    try {
      const result = await switchActiveEnvironment({
        environment: req.body?.environment,
        confirmPhrase: req.body?.confirmPhrase,
        actorId: actorOf(req),
        ipAddress: req.ip ?? null,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
      });
      return res.json({ success: true, data: result });
    } catch (error) {
      return fail(res, error, "Failed to switch the courier active environment");
    }
  },

  async listProviders(req: AuthRequest, res: Response) {
    try {
      return res.json({
        success: true,
        data: await syncService.listProviders(requireEnvironment(req.query.environment)),
      });
    } catch (error) {
      return fail(res, error, "Failed to list courier providers");
    }
  },

  // ── connection test + history ────────────────────────────────────────────
  // Read-only by contract: the probe never creates an order, booking or
  // pickup. Environment is required and never defaulted. A PRODUCTION test
  // must carry confirmProduction:true (the UI's red confirm modal).

  async testConnection(req: AuthRequest, res: Response) {
    try {
      const provider = String(req.body?.providerId ?? req.body?.provider ?? "");
      if (!provider) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const data = await connectionService.testConnection({
        provider,
        environment: requireEnvironment(req.body?.environment),
        credentialId:
          typeof req.body?.credentialId === "string" ? req.body.credentialId : null,
        trigger: "MANUAL_TEST",
        adminUserId: actorOf(req),
        confirmProduction: req.body?.confirmProduction === true,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to test courier connection");
    }
  },

  async listConnectionChecks(req: AuthRequest, res: Response) {
    try {
      const providerId =
        typeof req.query.providerId === "string" ? req.query.providerId : undefined;
      const data = await connectionService.listChecks({
        environment: requireEnvironment(req.query.environment),
        providerId,
        take: req.query.take ? Number(req.query.take) : undefined,
        skip: req.query.skip ? Number(req.query.skip) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to list courier connection checks");
    }
  },

  async startSync(req: AuthRequest, res: Response) {
    try {
      const run = await syncService.startSync({
        provider: String(req.params.provider ?? ""),
        syncType: "LOCATIONS",
        initiatedBy: actorOf(req),
        environment: requireEnvironment(req.body?.environment),
        // Optional Pathao city filter; the service validates it and stores it
        // in the run's checkpoint so a resume keeps it.
        ...(req.body?.cityIds !== undefined ? { cityIds: req.body.cityIds } : {}),
      });
      return res.status(202).json({ success: true, data: run });
    } catch (error) {
      return fail(res, error, "Failed to start courier location sync");
    }
  },

  /** Read-only city list for the sync filter: already-synced catalogue, or
   *  one provider city request when nothing is synced yet. */
  async listProviderCities(req: AuthRequest, res: Response) {
    try {
      return res.json({
        success: true,
        data: await syncService.listCityOptions({
          provider: String(req.params.provider ?? ""),
          environment: requireEnvironment(req.query.environment),
        }),
      });
    } catch (error) {
      return fail(res, error, "Failed to list provider cities");
    }
  },

  // ── rate limits ──────────────────────────────────────────────────────────
  // Read-only state is available to admins AND employees; only ADMIN may
  // change a provider's limits (enforced per-route).

  async listRateLimits(req: AuthRequest, res: Response) {
    try {
      return res.json({
        success: true,
        data: await listRateLimitViews(requireEnvironment(req.query.environment)),
      });
    } catch (error) {
      return fail(res, error, "Failed to load courier rate limits");
    }
  },

  async updateRateLimits(req: AuthRequest, res: Response) {
    try {
      const data = await updateProviderRateLimitSettings(
        String(req.params.provider ?? ""),
        requireEnvironment(req.body?.environment),
        req.body,
      );
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to update courier rate limits");
    }
  },

  async listRuns(req: AuthRequest, res: Response) {
    try {
      const runs = await syncService.listRuns({
        providerId: typeof req.query.providerId === "string" ? req.query.providerId : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        take: req.query.take ? Number(req.query.take) : undefined,
      });
      return res.json({ success: true, data: runs });
    } catch (error) {
      return fail(res, error, "Failed to list sync runs");
    }
  },

  async getRun(req: AuthRequest, res: Response) {
    try {
      return res.json({ success: true, data: await syncService.getRun(String(req.params.runId)) });
    } catch (error) {
      return fail(res, error, "Failed to load sync run");
    }
  },

  async resumeRun(req: AuthRequest, res: Response) {
    try {
      const run = await syncService.resumeRun(
        String(req.params.runId),
        requireEnvironment(req.body?.environment),
      );
      return res.status(202).json({ success: true, data: run });
    } catch (error) {
      return fail(res, error, "Failed to resume sync run");
    }
  },

  async retryFailed(req: AuthRequest, res: Response) {
    try {
      const run = await syncService.resumeRun(
        String(req.params.runId),
        requireEnvironment(req.body?.environment),
      );
      return res.status(202).json({ success: true, data: run });
    } catch (error) {
      return fail(res, error, "Failed to retry failed sync batches");
    }
  },

  async cancelRun(req: AuthRequest, res: Response) {
    try {
      return res.json({
        success: true,
        data: await syncService.cancelRun(
          String(req.params.runId),
          requireEnvironment(req.body?.environment),
        ),
      });
    } catch (error) {
      return fail(res, error, "Failed to cancel sync run");
    }
  },

  async listProviderLocations(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.query.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const isPresent =
        req.query.isPresent === undefined
          ? undefined
          : String(req.query.isPresent) !== "false";
      const data = await syncService.listProviderLocations({
        providerId,
        environment: requireEnvironment(req.query.environment),
        isPresent,
        level: typeof req.query.level === "string" ? req.query.level : undefined,
        q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined,
        mapped: req.query.mapped === "yes" || req.query.mapped === "no" ? req.query.mapped : undefined,
        take: req.query.take ? Number(req.query.take) : undefined,
        skip: req.query.skip ? Number(req.query.skip) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to list provider locations");
    }
  },

  /** Stored-state catalogue overview (level/presence/mapping coverage). */
  async catalogueSummary(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.query.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const data = await syncService.catalogueSummary({
        providerId,
        environment: requireEnvironment(req.query.environment),
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to build catalogue summary");
    }
  },

  /**
   * Server-side XLSX export. providerId = a provider id or "all"; scope =
   * locations | mappings | all (default). Read-only; honours the same filters
   * as the catalogue browser (q, level, isPresent, mapped) plus an optional
   * comma-separated ids list for selected-record export.
   */
  async exportCatalogue(req: AuthRequest, res: Response) {
    try {
      const environment = requireEnvironment(req.query.environment);
      const providerParam = String(req.query.providerId ?? "");
      const scope = String(req.query.scope ?? "all");
      if (!["locations", "mappings", "all"].includes(scope)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_SCOPE",
          message: "scope must be locations, mappings or all",
        });
      }

      const allProviders = (await syncService.listProviders(environment)) as any[];
      const providerIds =
        providerParam === "all" || providerParam === ""
          ? allProviders.map((p) => p.id)
          : [providerParam];
      const providers = allProviders.filter((p) => providerIds.includes(p.id));
      if (!providers.length) {
        return res.status(404).json({
          success: false,
          code: "PROVIDER_NOT_FOUND",
          message: "No matching courier provider",
        });
      }

      const idsFilter =
        typeof req.query.ids === "string" && req.query.ids.trim()
          ? new Set(req.query.ids.split(",").map((v) => v.trim()).filter(Boolean))
          : null;
      const filters: {
        q?: string;
        level?: string;
        isPresent?: boolean;
        mapped?: "yes" | "no";
      } = {
        q: typeof req.query.q === "string" && req.query.q.trim() ? req.query.q.trim() : undefined,
        level: typeof req.query.level === "string" && req.query.level ? req.query.level : undefined,
        isPresent:
          req.query.isPresent === undefined ? undefined : String(req.query.isPresent) !== "false",
        mapped:
          req.query.mapped === "yes" || req.query.mapped === "no"
            ? (req.query.mapped as "yes" | "no")
            : undefined,
      };

      const locations: any[] = [];
      const mappings: any[] = [];

      if (scope !== "mappings") {
        // Export walks the same filtered query the UI uses but without the
        // 200-row page cap — batched at 1000 to bound memory.
        for (const pid of providerIds) {
          let skip = 0;
          for (;;) {
            const page = await syncService.listProviderLocations({
              providerId: pid,
              environment,
              ...filters,
              take: 1000,
              skip,
            });
            locations.push(...(page.rows as any[]));
            skip += page.rows.length;
            if (!page.rows.length || skip >= page.total || skip >= 100_000) break;
          }
        }
        if (idsFilter) {
          // ids refer to provider-location row ids.
          const kept = locations.filter((l) => idsFilter.has(String(l.id)));
          locations.length = 0;
          locations.push(...kept);
        }
      }

      if (scope !== "locations") {
        const db = (await import("../../config/prisma.ts")).prisma as any;
        const where: Record<string, any> = {
          courierProviderId: { in: providerIds },
          environment,
        };
        const rows = await db.courierServicableAreas.findMany({
          where,
          orderBy: [{ courierProviderId: "asc" }, { lastSyncedAt: "desc" }],
          take: 50_000,
        });
        const locIds = [...new Set(rows.map((r: any) => r.locationId))];
        const locs: any[] = locIds.length
          ? await db.locations.findMany({
              where: { id: { in: locIds } },
              select: { id: true, name: true, parent_id: true },
            })
          : [];
        const distIds = [...new Set(locs.map((l: any) => l.parent_id).filter(Boolean))];
        const dists: any[] = distIds.length
          ? await db.locations.findMany({
              where: { id: { in: distIds } },
              select: { id: true, name: true },
            })
          : [];
        const locById = new Map<string, any>(locs.map((l: any) => [l.id, l]));
        const distById = new Map<string, any>(dists.map((d: any) => [d.id, d.name]));
        for (const r of rows) {
          const thana = locById.get(r.locationId);
          mappings.push({
            ...r,
            locationName: thana?.name ?? null,
            districtName: thana?.parent_id ? distById.get(thana.parent_id) ?? null : null,
          });
        }
        if (idsFilter) {
          const kept = mappings.filter((m) => idsFilter.has(String(m.id)));
          mappings.length = 0;
          mappings.push(...kept);
        }
      }

      const buffer = await buildCourierWorkbook({
        environment,
        providers: providers.map((p) => ({ id: p.id, slug: p.slug, displayName: p.displayName })),
        providerIds,
        locations,
        mappings,
        filters,
      });
      const stamp = new Date().toISOString().slice(0, 10);
      const slug = providerParam === "all" ? "all-providers" : (providers[0]?.slug ?? providerParam);
      return sendWorkbook(res, buffer, `courier-${scope}-${slug}-${environment.toLowerCase()}-${stamp}.xlsx`);
    } catch (error) {
      return fail(res, error, "Failed to export courier data");
    }
  },

  async dataQuality(req: AuthRequest, res: Response) {
    try {
      return res.json({
        success: true,
        data: await syncService.dataQuality(requireEnvironment(req.query.environment)),
      });
    } catch (error) {
      return fail(res, error, "Failed to build data-quality report");
    }
  },

  // ── mapping: dry-run first, AUTO-only writes, no overwrite/delete ─────────

  async previewMappings(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.query.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const data = await mappingService.preview({
        providerId,
        environment: requireEnvironment(req.query.environment),
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to preview location mappings");
    }
  },

  async applyMappings(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.body?.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const data = await mappingService.apply({
        providerId,
        environment: requireEnvironment(req.body?.environment),
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to apply high-confidence mappings");
    }
  },

  async listMappings(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.query.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const data = await mappingService.list({
        providerId,
        environment: requireEnvironment(req.query.environment),
        take: req.query.take ? Number(req.query.take) : undefined,
        skip: req.query.skip ? Number(req.query.skip) : undefined,
        q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined,
        isActive:
          req.query.isActive === undefined ? undefined : String(req.query.isActive) !== "false",
        legacyUnverified:
          req.query.legacyUnverified === undefined
            ? undefined
            : String(req.query.legacyUnverified) === "true",
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to list location mappings");
    }
  },

  async createReviewedMapping(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.createManual({
        providerId: String(req.body?.providerId ?? ""),
        environment: requireEnvironment(req.body?.environment),
        unitKey: String(req.body?.unitKey ?? ""),
        locationId: String(req.body?.locationId ?? ""),
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.status(201).json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to save reviewed mapping");
    }
  },

  /**
   * PATCH /mappings/:id — re-point the master thana and/or set isActive and
   * legacyUnverified (verify). All changes are audit-logged.
   */
  async updateMappingLocation(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.updateMapping({
        id: String(req.params.mappingId ?? ""),
        locationId:
          req.body?.locationId === undefined ? undefined : String(req.body.locationId),
        isActive: req.body?.isActive === undefined ? undefined : Boolean(req.body.isActive),
        legacyUnverified:
          req.body?.legacyUnverified === undefined
            ? undefined
            : Boolean(req.body.legacyUnverified),
        environment: requireEnvironment(req.body?.environment),
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to update mapping");
    }
  },

  /**
   * DELETE /mappings/:id — hard delete with a mandatory audit snapshot written
   * first. confirm must be true; PRODUCTION additionally requires
   * confirmPhrase "PRODUCTION". There is no soft-delete column on the model,
   * so deletion is real — the audit row is the restore path (re-create from
   * oldData).
   */
  async deleteMapping(req: AuthRequest, res: Response) {
    try {
      const environment = requireEnvironment(req.body?.environment);
      if (req.body?.confirm !== true) {
        return res.status(400).json({
          success: false,
          code: "CONFIRM_REQUIRED",
          message: "confirm: true is required to delete a mapping",
        });
      }
      if (
        environment === "PRODUCTION" &&
        String(req.body?.confirmPhrase ?? "") !== "PRODUCTION"
      ) {
        return res.status(400).json({
          success: false,
          code: "CONFIRM_PHRASE_REQUIRED",
          message: 'Production mapping deletion requires confirmPhrase: "PRODUCTION"',
        });
      }
      const data = await mappingService.deleteMapping({
        id: String(req.params.mappingId ?? ""),
        environment,
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to delete mapping");
    }
  },

  /** POST /mappings/bulk-delete — ids[] + environment; audit per record with a
   *  shared bulkOperationId. Atomic when the db supports transactions. */
  async bulkDeleteMappings(req: AuthRequest, res: Response) {
    try {
      const environment = requireEnvironment(req.body?.environment);
      if (req.body?.confirm !== true) {
        return res.status(400).json({
          success: false,
          code: "CONFIRM_REQUIRED",
          message: "confirm: true is required for bulk delete",
        });
      }
      if (
        environment === "PRODUCTION" &&
        String(req.body?.confirmPhrase ?? "") !== "PRODUCTION"
      ) {
        return res.status(400).json({
          success: false,
          code: "CONFIRM_PHRASE_REQUIRED",
          message: 'Production bulk delete requires confirmPhrase: "PRODUCTION"',
        });
      }
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
      const data = await mappingService.bulkDeleteMappings({
        ids,
        environment,
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to bulk delete mappings");
    }
  },

  /** GET /mappings/:id/history — audit trail for one mapping. */
  async mappingHistory(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.mappingHistory(String(req.params.mappingId ?? ""));
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to load mapping history");
    }
  },

  /** GET /mappings/directory — master-location-first paginated directory with
   *  per-provider mapping status for the requested environment. */
  async directoryMappings(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.directory({
        environment: requireEnvironment(req.query.environment),
        q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined,
        districtId: typeof req.query.districtId === "string" ? req.query.districtId : undefined,
        providerId: typeof req.query.providerId === "string" ? req.query.providerId : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        page: req.query.page ? Number(req.query.page) : undefined,
        take: req.query.take ? Number(req.query.take) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to load mapping directory");
    }
  },

  /** GET /mappings/directory/:locationId — one master location with per-provider
   *  mappings, candidate provider units and audit history. */
  async directoryDetail(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.directoryDetail(
        String(req.params.locationId ?? ""),
        requireEnvironment(req.query.environment),
      );
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to load mapping detail");
    }
  },

  /** POST /mappings/bulk-apply — explicit {unitKey, locationId} pairs for one
   *  provider+environment. Per-row results; partial success is expected. */
  async bulkApplyMappings(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.body?.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const data = await mappingService.bulkApply({
        providerId,
        environment: requireEnvironment(req.body?.environment),
        items: items.map((i: any) => ({
          unitKey: String(i?.unitKey ?? ""),
          locationId: String(i?.locationId ?? ""),
        })),
        actor: mappingActor(req),
        reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to apply bulk mappings");
    }
  },

  /** GET /mappings/preview-export — dry-run results as .xlsx. */
  async exportMappingPreview(req: AuthRequest, res: Response) {
    try {
      const providerId = String(req.query.providerId ?? "");
      if (!providerId) {
        return res.status(400).json({
          success: false,
          code: "PROVIDER_ID_REQUIRED",
          message: "providerId is required",
        });
      }
      const environment = requireEnvironment(req.query.environment);
      const preview = await mappingService.preview({ providerId, environment });
      const providers = (await syncService.listProviders(environment)) as any[];
      const provider = providers.find((p) => p.id === providerId);
      const buffer = await buildPreviewWorkbook({
        providerName: provider?.displayName ?? providerId,
        environment,
        stats: preview.stats as unknown as Record<string, number>,
        rows: preview.rows.map((r) => {
          const cand = r.decision.candidates?.[0];
          const master =
            r.decision.masterLocationId != null
              ? (r.decision.candidates?.find((c) => c.id === r.decision.masterLocationId) ??
                (r.decision.status === "AUTO" && cand
                  ? { name: cand.name, parentDistrictName: cand.parentDistrictName }
                  : null))
              : null;
          return {
            unitKey: r.unit.key,
            name: r.unit.name,
            cityName: r.unit.cityName,
            zoneName: r.unit.zoneName,
            cityExternalId: r.unit.cityExternalId,
            zoneExternalId: r.unit.zoneExternalId,
            areaId: r.unit.areaId,
            areaName: r.unit.areaName,
            representative: r.unit.representative,
            memberCount: r.unit.memberCount,
            homeDeliveryAvailable: r.unit.homeDeliveryAvailable,
            pickupAvailable: r.unit.pickupAvailable,
            status: r.decision.status,
            method: r.decision.method,
            reason: r.decision.reason,
            masterLocationId: r.decision.masterLocationId,
            masterName: (master as any)?.name ?? null,
            masterDistrict: (master as any)?.parentDistrictName ?? null,
            candidates: (r.decision.candidates ?? []).map((c) => ({
              name: c.name,
              district: c.parentDistrictName,
            })),
          };
        }),
      });
      return sendWorkbook(
        res,
        buffer,
        `courier-dryrun-${provider?.slug ?? providerId}-${environment.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
    } catch (error) {
      return fail(res, error, "Failed to export mapping dry-run");
    }
  },

  async searchMasterLocations(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.masterLocations({
        q: typeof req.query.q === "string" ? req.query.q.slice(0, 100) : undefined,
        take: req.query.take ? Number(req.query.take) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to search master locations");
    }
  },
};

export default CourierHubController;
