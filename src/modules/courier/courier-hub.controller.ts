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
        take: req.query.take ? Number(req.query.take) : undefined,
        skip: req.query.skip ? Number(req.query.skip) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to list provider locations");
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
      });
      return res.status(201).json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to save reviewed mapping");
    }
  },

  async updateMappingLocation(req: AuthRequest, res: Response) {
    try {
      const data = await mappingService.updateLocation({
        id: String(req.params.mappingId ?? ""),
        locationId: String(req.body?.locationId ?? ""),
        environment: requireEnvironment(req.body?.environment),
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error, "Failed to update mapping location");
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
