// src/modules/courier/courier-hub.routes.ts
//
// Mounted at /api/courier/hub (registered BEFORE the legacy /api/courier
// router). Admin/employee only; vendor staff are blocked explicitly.
//
// No route returns a credential, and no route accepts a client-supplied
// secret. Provider API calls happen only inside a sync run. The admin UI's
// environment switch is the only source of environment: every sync/mapping
// request must carry it explicitly (missing → 400 ENVIRONMENT_REQUIRED).

import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../../middlewares/auth.middleware.ts";
import { blockVendorEmployees } from "../../middlewares/permission.middleware.ts";
import { CourierHubController } from "./courier-hub.controller.ts";

export const courierHubRouter = Router();

courierHubRouter.use(
  authenticateUser,
  authorizeRoles("ADMIN", "EMPLOYEE"),
  blockVendorEmployees,
);

courierHubRouter.get("/capabilities", CourierHubController.capabilities);
courierHubRouter.get("/server-info", CourierHubController.serverInfo);

// The ONE live environment for quotes/booking/tracking. Reading is available
// to employees; switching it is ADMIN only and audited.
courierHubRouter.get("/active-environment", CourierHubController.getActiveEnvironment);
courierHubRouter.put(
  "/active-environment",
  authorizeRoles("ADMIN"),
  CourierHubController.updateActiveEnvironment,
);

courierHubRouter.get("/providers", CourierHubController.listProviders);
courierHubRouter.post("/providers/:provider/sync", CourierHubController.startSync);
courierHubRouter.get("/providers/:provider/cities", CourierHubController.listProviderCities);

// Read-only connection probe + append-only history. environment is required
// on both routes; a failed probe is still a successful request (HTTP 200 with
// data.ok=false). PRODUCTION requires the UI confirm flag.
courierHubRouter.post("/connection-checks/test", CourierHubController.testConnection);
courierHubRouter.get("/connection-checks", CourierHubController.listConnectionChecks);

courierHubRouter.get("/sync-runs", CourierHubController.listRuns);

// Per-(provider, environment) rate limits. Read-only state is admin/employee;
// changing a limit is ADMIN only (router already blocks vendor staff).
courierHubRouter.get("/rate-limits", CourierHubController.listRateLimits);
courierHubRouter.put(
  "/rate-limits/:provider",
  authorizeRoles("ADMIN"),
  CourierHubController.updateRateLimits,
);

courierHubRouter.get("/sync-runs/:runId", CourierHubController.getRun);
courierHubRouter.post("/sync-runs/:runId/resume", CourierHubController.resumeRun);
courierHubRouter.post("/sync-runs/:runId/retry-failed", CourierHubController.retryFailed);
courierHubRouter.post("/sync-runs/:runId/cancel", CourierHubController.cancelRun);

courierHubRouter.get("/provider-locations", CourierHubController.listProviderLocations);
courierHubRouter.get("/catalogue-summary", CourierHubController.catalogueSummary);
courierHubRouter.get("/export", CourierHubController.exportCatalogue);
courierHubRouter.get("/data-quality", CourierHubController.dataQuality);

// Location mapping. preview/apply are dry-run-first; apply only inserts AUTO
// rows and never updates or deletes an existing mapping.
courierHubRouter.get("/mappings/preview", CourierHubController.previewMappings);
courierHubRouter.get("/mappings/preview-export", CourierHubController.exportMappingPreview);
courierHubRouter.post("/mappings/apply", CourierHubController.applyMappings);
courierHubRouter.post("/mappings/review", CourierHubController.createReviewedMapping);
courierHubRouter.post("/mappings/bulk-delete", CourierHubController.bulkDeleteMappings);
courierHubRouter.post("/mappings/bulk-apply", CourierHubController.bulkApplyMappings);
courierHubRouter.get("/mappings/directory", CourierHubController.directoryMappings);
courierHubRouter.get("/mappings/directory/:locationId", CourierHubController.directoryDetail);
courierHubRouter.get("/mappings", CourierHubController.listMappings);
courierHubRouter.patch("/mappings/:mappingId", CourierHubController.updateMappingLocation);
courierHubRouter.delete("/mappings/:mappingId", CourierHubController.deleteMapping);
courierHubRouter.get("/mappings/:mappingId/history", CourierHubController.mappingHistory);
courierHubRouter.get("/mappings/locations", CourierHubController.searchMasterLocations);

export default courierHubRouter;
