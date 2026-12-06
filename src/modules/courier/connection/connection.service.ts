// src/modules/courier/connection/connection.service.ts
//
// Admin "Test connection" orchestration and courier_connection_checks history.
//
// The probe is read-only by contract:
//   · Pathao step 1 issues an OAuth token (POST issue-token, password grant) —
//     no order, booking or pickup is created; step 2 lists cities.
//   · RedX step 2 lists areas with the saved API-ACCESS-TOKEN.
//   · Steadfast step 2 reads the balance (GET /get_balance). It has no sandbox
//     host, so a SANDBOX test is refused before any network call.
//
// Step 3 is the host check. For SANDBOX the non-configurable allowlist is
// enforced BEFORE steps 1–2 run, so a sandbox test can never reach a
// production endpoint even if the provider row is mis-set.
//
// Secrets: a token is never returned, logged or stored by this module. Only
// `expires_in` and the credential's `tokenExpiresAt` metadata are surfaced.

import { prisma } from "../../../config/prisma.ts";
import type {
  ProviderConnectionProbe,
  ProviderEnvironment,
} from "../providers/adapter.types.ts";
import { defaultAdapterRegistry, type AdapterRegistry } from "../providers/registry.ts";
import { EnvironmentMismatchError, requireEnvironment } from "../environment.ts";
import { SANDBOX_HOST_ALLOWLIST, endpointHost } from "../sandbox-allowlist.ts";
import { withProviderPriority } from "../rate-limit/rate-limit.service.ts";
import {
  CONNECTION_REQUEST_TIMEOUT_MS,
  classifyProviderFailure,
  classifyStoredFailure,
} from "./connection.classifier.ts";
import {
  ConnectionCredentialNotFoundError,
  ConnectionCredentialScopeError,
  ConnectionProviderNotFoundError,
  ConnectionProductionConfirmError,
  type ConnectionCategory,
  type ConnectionCheckInput,
  type ConnectionStepResult,
  type ConnectionTestResult,
  type ConnectionTrigger,
  type TokenStatus,
} from "./connection.types.ts";

const CREDENTIAL_SELECT = {
  id: true,
  courierProviderId: true,
  vendorId: true,
  environment: true,
  isActive: true,
  tokenExpiresAt: true,
  updatedAt: true,
} as const;

export interface ConnectionLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

/** Prisma subset the connection service needs; tests provide in-memory fakes. */
export interface ConnectionDb {
  courierProviders: {
    findFirst(args: { where: Record<string, any> }): Promise<any>;
    findUnique(args: { where: Record<string, any> }): Promise<any>;
  };
  courierCredential: {
    findFirst(args: { where: Record<string, any>; select?: any; orderBy?: any }): Promise<any>;
    findUnique(args: { where: Record<string, any>; select?: any }): Promise<any>;
  };
  courierConnectionCheck: {
    create(args: { data: Record<string, any> }): Promise<any>;
    findMany(args?: { where?: any; orderBy?: any; take?: number; skip?: number }): Promise<any[]>;
    count(args?: { where?: any }): Promise<number>;
  };
}

export interface TestConnectionInput {
  /** Provider row id or slug. */
  provider: string;
  environment: ProviderEnvironment;
  /** Optional explicit credential; defaults to the active platform row. */
  credentialId?: string | null;
  trigger?: ConnectionTrigger;
  adminUserId?: string | null;
  /** PRODUCTION tests must carry the UI confirm-modal acknowledgement. */
  confirmProduction?: boolean;
}

export interface ListChecksInput {
  environment: ProviderEnvironment;
  providerId?: string;
  take?: number;
  skip?: number;
}

export interface ConnectionServiceDeps {
  db: ConnectionDb;
  registry: AdapterRegistry;
  now: () => Date;
  logger: ConnectionLogger;
  timeoutMs: number;
}

const consoleLogger: ConnectionLogger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg, err) => console.error(msg, err ?? ""),
};

const normalizeEnvironment = (value: unknown): ProviderEnvironment =>
  String(value ?? "").trim().toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";

const truncate = (value: string, max = 300) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** Strips response-only fields (`skipped`) before a step becomes a DB row. */
const rowOf = (step: ConnectionStepResult, credentialId: string | null) => ({
  credentialId,
  step: step.step,
  ok: step.ok,
  category: step.category,
  httpStatus: step.httpStatus,
  latencyMs: step.latencyMs,
  hostCalled: step.hostCalled,
  message: step.message,
});

export function createConnectionService(overrides: Partial<ConnectionServiceDeps> = {}) {
  const deps: ConnectionServiceDeps = {
    db: (overrides.db ?? (prisma as unknown as ConnectionDb)) as ConnectionDb,
    registry: overrides.registry ?? defaultAdapterRegistry,
    now: overrides.now ?? (() => new Date()),
    logger: overrides.logger ?? consoleLogger,
    timeoutMs: overrides.timeoutMs ?? CONNECTION_REQUEST_TIMEOUT_MS,
  };

  async function resolveProvider(identifier: string) {
    if (!identifier) throw new ConnectionProviderNotFoundError(identifier);
    const row = await deps.db.courierProviders.findFirst({
      where: { OR: [{ id: identifier }, { slug: identifier.toLowerCase() }] },
    });
    if (!row) throw new ConnectionProviderNotFoundError(identifier);
    return row;
  }

  async function resolveCredential(
    providerId: string,
    environment: ProviderEnvironment,
    credentialId?: string | null,
  ) {
    const row = credentialId
      ? await deps.db.courierCredential.findUnique({
          where: { id: credentialId },
          select: CREDENTIAL_SELECT,
        })
      : await deps.db.courierCredential.findFirst({
          where: {
            courierProviderId: providerId,
            vendorId: null,
            environment,
            isActive: true,
          },
          select: CREDENTIAL_SELECT,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });

    if (!row) {
      if (credentialId) throw new ConnectionCredentialNotFoundError(credentialId);
      return null;
    }
    if (row.courierProviderId !== providerId) {
      throw new ConnectionCredentialScopeError("That credential belongs to a different provider");
    }
    if (row.vendorId) {
      throw new ConnectionCredentialScopeError(
        "Vendor credentials cannot be tested from the admin hub; use the platform credential",
      );
    }
    const rowEnvironment = normalizeEnvironment(row.environment);
    if (rowEnvironment !== environment) {
      throw new EnvironmentMismatchError(rowEnvironment, environment);
    }
    return row;
  }

  async function recordRows(rows: ConnectionCheckInput[]): Promise<boolean> {
    for (const row of rows) {
      try {
        await deps.db.courierConnectionCheck.create({ data: row as unknown as Record<string, any> });
      } catch (err) {
        deps.logger.warn(
          `[courier-connection] history write failed (is the courier_connection_checks migration applied?): ${
            (err as Error)?.message ?? err
          }`,
        );
        return false;
      }
    }
    return true;
  }

  async function tokenExpiryFor(
    credentialId: string,
    expiresInSeconds: number | null,
  ): Promise<Date | null> {
    if (expiresInSeconds && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0) {
      return new Date(deps.now().getTime() + expiresInSeconds * 1000);
    }
    try {
      const row = await deps.db.courierCredential.findUnique({
        where: { id: credentialId },
        select: { tokenExpiresAt: true },
      });
      return row?.tokenExpiresAt ? new Date(row.tokenExpiresAt) : null;
    } catch {
      return null;
    }
  }

  /** Returns the failed step result when the host may not be called at all. */
  function preflightHostFailure(params: {
    providerLabel: string;
    environment: ProviderEnvironment;
    baseUrl: unknown;
    host: string;
    probe: ProviderConnectionProbe;
  }): ConnectionStepResult | null {
    const { providerLabel, environment, host, probe } = params;

    if (environment === "SANDBOX" && !probe.supportsSandbox) {
      return {
        step: "HOST_CHECK",
        ok: false,
        skipped: false,
        category: "NOT_CONFIGURED",
        httpStatus: null,
        latencyMs: null,
        hostCalled: null,
        message: `${providerLabel} has no sandbox endpoint. Switch to PRODUCTION to test it.`,
      };
    }
    if (!host) {
      return {
        step: "HOST_CHECK",
        ok: false,
        skipped: false,
        category: "BAD_URL",
        httpStatus: null,
        latencyMs: null,
        hostCalled: null,
        message: `The ${providerLabel} ${environment.toLowerCase()} base URL is missing or invalid. Check it on the Providers page.`,
      };
    }
    if (environment === "SANDBOX" && !SANDBOX_HOST_ALLOWLIST.has(host)) {
      return {
        step: "HOST_CHECK",
        ok: false,
        skipped: false,
        category: "BAD_URL",
        httpStatus: null,
        latencyMs: null,
        hostCalled: host,
        message: `Sandbox test refused: "${host}" is not an allowlisted sandbox host. Check the base URL on the Providers page.`,
      };
    }
    if (environment === "PRODUCTION" && SANDBOX_HOST_ALLOWLIST.has(host)) {
      return {
        step: "HOST_CHECK",
        ok: false,
        skipped: false,
        category: "BAD_URL",
        httpStatus: null,
        latencyMs: null,
        hostCalled: host,
        message: `"${host}" is a sandbox host. Switch the environment switch to SANDBOX.`,
      };
    }
    return null;
  }

  async function testConnection(input: TestConnectionInput): Promise<ConnectionTestResult> {
    const environment = requireEnvironment(input.environment);
    if (environment === "PRODUCTION" && input.confirmProduction !== true) {
      throw new ConnectionProductionConfirmError();
    }

    const provider = await resolveProvider(String(input.provider ?? ""));
    const adapter = deps.registry.get(provider.slug);
    if (!adapter) {
      // An unknown slug has no probe; report it as not configured instead of
      // pretending a network call happened.
    }
    const probe = adapter?.connection ?? null;
    const providerLabel =
      adapter?.displayName ?? provider.displayName ?? provider.name ?? provider.slug ?? "Provider";
    const checkedAt = deps.now();
    const trigger: ConnectionTrigger = input.trigger ?? "MANUAL_TEST";
    const adminUserId = input.adminUserId ?? null;

    const baseResult = {
      provider: {
        id: provider.id as string,
        slug: provider.slug as string,
        name: (provider.name ?? provider.slug) as string,
        displayName: providerLabel,
      },
      environment,
      checkedAt: checkedAt.toISOString(),
    };

    const persist = async (
      rows: Omit<ConnectionCheckInput, "courierProviderId" | "environment" | "checkedAt" | "trigger" | "adminUserId">[],
    ) =>
      recordRows(
        rows.map((row) => ({
          ...row,
          courierProviderId: provider.id,
          environment,
          checkedAt,
          trigger,
          adminUserId,
        })),
      );

    if (!probe) {
      const message = `${providerLabel} does not expose a read-only connection check.`;
      const historyRecorded = await persist([
        {
          credentialId: null,
          step: null,
          ok: false,
          category: "NOT_CONFIGURED",
          httpStatus: null,
          latencyMs: null,
          hostCalled: null,
          message,
        },
      ]);
      return {
        ok: false,
        message,
        ...baseResult,
        credentialId: null,
        historyRecorded,
        steps: [],
        tokenStatus: { state: "not_issued", expiresAt: null, reason: message },
      };
    }

    const credential = await resolveCredential(
      provider.id,
      environment,
      input.credentialId ?? null,
    );

    if (!credential) {
      const message = `No active ${providerLabel} ${environment.toLowerCase()} credentials are saved. Add them on the Credentials page first.`;
      const historyRecorded = await persist([
        {
          credentialId: null,
          step: null,
          ok: false,
          category: "NOT_CONFIGURED",
          httpStatus: null,
          latencyMs: null,
          hostCalled: null,
          message,
        },
      ]);
      return {
        ok: false,
        message,
        ...baseResult,
        credentialId: null,
        historyRecorded,
        steps: [],
        tokenStatus: { state: "not_issued", expiresAt: null, reason: message },
      };
    }

    if (credential.isActive === false) {
      const message = `The saved ${providerLabel} ${environment.toLowerCase()} credential is inactive. Activate it on the Credentials page first.`;
      const historyRecorded = await persist([
        {
          credentialId: credential.id,
          step: null,
          ok: false,
          category: "NOT_CONFIGURED",
          httpStatus: null,
          latencyMs: null,
          hostCalled: null,
          message,
        },
      ]);
      return {
        ok: false,
        message,
        ...baseResult,
        credentialId: credential.id,
        historyRecorded,
        steps: [],
        tokenStatus: { state: "not_issued", expiresAt: null, reason: message },
      };
    }

    const baseUrl =
      environment === "SANDBOX" ? provider.sandboxBaseUrl : provider.productionBaseUrl;
    const host = endpointHost(baseUrl);

    // Host safety is enforced BEFORE any token/read call.
    const hostFailure = preflightHostFailure({
      providerLabel,
      environment,
      baseUrl,
      host,
      probe,
    });

    if (hostFailure) {
      const tokenSkipped: ConnectionStepResult = {
        step: "TOKEN",
        ok: false,
        skipped: true,
        category: hostFailure.category,
        httpStatus: null,
        latencyMs: null,
        hostCalled: hostFailure.hostCalled,
        message: "Step 1 skipped because the host check failed.",
      };
      const readSkipped: ConnectionStepResult = {
        step: "READ_ONLY_CALL",
        ok: false,
        skipped: true,
        category: hostFailure.category,
        httpStatus: null,
        latencyMs: null,
        hostCalled: hostFailure.hostCalled,
        message: "Step 2 skipped because the host check failed.",
      };
      const historyRecorded = await persist([
        {
          credentialId: credential.id,
          step: "HOST_CHECK",
          ok: false,
          category: hostFailure.category,
          httpStatus: null,
          latencyMs: null,
          hostCalled: hostFailure.hostCalled,
          message: hostFailure.message,
        },
      ]);
      return {
        ok: false,
        message: hostFailure.message,
        ...baseResult,
        credentialId: credential.id,
        historyRecorded,
        steps: [tokenSkipped, readSkipped, hostFailure],
        tokenStatus: { state: "not_issued", expiresAt: null, reason: hostFailure.message },
      };
    }

    const steps: ConnectionStepResult[] = [];
    const rowsToPersist: Omit<
      ConnectionCheckInput,
      "courierProviderId" | "environment" | "checkedAt" | "trigger" | "adminUserId"
    >[] = [];
    let tokenStatus: TokenStatus;

    // ── Step 1: TOKEN ────────────────────────────────────────────────────────
    let tokenCategory: ConnectionCategory | null = null;
    if (probe.issueToken) {
      const startedAt = deps.now().getTime();
      try {
        const issued = await withProviderPriority("TEST", () =>
          probe.issueToken!(provider.id, environment),
        );
        const latencyMs = Math.max(deps.now().getTime() - startedAt, 0);
        const expiresAt = await tokenExpiryFor(credential.id, issued.expiresInSeconds);
        const message = `${providerLabel} login succeeded; a token was issued${
          expiresAt ? ` (expires ${expiresAt.toISOString()})` : ""
        }.`;
        const step: ConnectionStepResult = {
          step: "TOKEN",
          ok: true,
          skipped: false,
          category: "OK",
          httpStatus: null,
          latencyMs,
          hostCalled: host,
          message,
        };
        steps.push(step);
        rowsToPersist.push(rowOf(step, credential.id));
        tokenStatus = {
          state: "issued",
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
          reason: null,
        };
      } catch (error) {
        const latencyMs = Math.max(deps.now().getTime() - startedAt, 0);
        const failure = classifyProviderFailure(error, {
          providerLabel,
          step: "TOKEN",
          timeoutMs: deps.timeoutMs,
        });
        tokenCategory = failure.category;
        const step: ConnectionStepResult = {
          step: "TOKEN",
          ok: false,
          skipped: false,
          category: failure.category,
          httpStatus: failure.httpStatus,
          latencyMs,
          hostCalled: host,
          message: failure.message,
        };
        steps.push(step);
        rowsToPersist.push(rowOf(step, credential.id));
        tokenStatus = {
          state: "not_issued",
          expiresAt: null,
          reason: failure.message,
        };
      }
    } else {
      const message = `Not applicable: ${providerLabel} uses a saved token/key.`;
      steps.push({
        step: "TOKEN",
        ok: true,
        skipped: true,
        category: "OK",
        httpStatus: null,
        latencyMs: null,
        hostCalled: host,
        message,
      });
      tokenStatus = { state: "not_applicable", expiresAt: null, reason: message };
    }

    // ── Step 2: READ-ONLY CALL ───────────────────────────────────────────────
    if (tokenCategory) {
      steps.push({
        step: "READ_ONLY_CALL",
        ok: false,
        skipped: true,
        category: tokenCategory,
        httpStatus: null,
        latencyMs: null,
        hostCalled: host,
        message: "Step 2 skipped because no token was issued.",
      });
    } else {
      const startedAt = deps.now().getTime();
      try {
        const result = await withProviderPriority("TEST", () =>
          probe.readOnly(provider.id, environment),
        );
        const latencyMs = Math.max(deps.now().getTime() - startedAt, 0);
        const count = result?.count;
        const message = `${providerLabel} read-only call to the ${probe.readOnlyLabel} succeeded${
          typeof count === "number" ? ` (${count} rows)` : ""
        }.`;
        const step: ConnectionStepResult = {
          step: "READ_ONLY_CALL",
          ok: true,
          skipped: false,
          category: "OK",
          httpStatus: null,
          latencyMs,
          hostCalled: host,
          message,
        };
        steps.push(step);
        rowsToPersist.push(rowOf(step, credential.id));
      } catch (error) {
        const latencyMs = Math.max(deps.now().getTime() - startedAt, 0);
        const failure = classifyProviderFailure(error, {
          providerLabel,
          step: "READ_ONLY_CALL",
          timeoutMs: deps.timeoutMs,
        });
        const step: ConnectionStepResult = {
          step: "READ_ONLY_CALL",
          ok: false,
          skipped: false,
          category: failure.category,
          httpStatus: failure.httpStatus,
          latencyMs,
          hostCalled: host,
          message: failure.message,
        };
        steps.push(step);
        rowsToPersist.push(rowOf(step, credential.id));
      }
    }

    // ── Step 3: HOST CHECK (already enforced) ────────────────────────────────
    const hostStep: ConnectionStepResult = {
      step: "HOST_CHECK",
      ok: true,
      skipped: false,
      category: "OK",
      httpStatus: null,
      latencyMs: null,
      hostCalled: host,
      message:
        environment === "SANDBOX"
          ? `${providerLabel} sandbox host ${host} is allowlisted.`
          : `${providerLabel} production host ${host} is configured.`,
    };
    steps.push(hostStep);
    rowsToPersist.push(rowOf(hostStep, credential.id));

    const historyRecorded = await persist(rowsToPersist);
    const failedStep = steps.find((step) => !step.ok && !step.skipped);
    const ok = steps.length > 0 && steps.every((step) => step.ok);
    const message = ok
      ? `${providerLabel} connection is working.`
      : failedStep?.message ?? `${providerLabel} connection check failed.`;

    return {
      ok,
      message: truncate(message),
      ...baseResult,
      credentialId: credential.id,
      historyRecorded,
      steps,
      tokenStatus,
    };
  }

  async function listChecks(input: ListChecksInput) {
    const environment = requireEnvironment(input.environment);
    const take = Math.min(Math.max(Number(input.take) || 50, 1), 100);
    const skip = Math.max(Number(input.skip) || 0, 0);
    const where: Record<string, any> = { environment };
    if (input.providerId) where.courierProviderId = input.providerId;

    try {
      const [rows, total] = await Promise.all([
        deps.db.courierConnectionCheck.findMany({
          where,
          orderBy: { checkedAt: "desc" },
          take,
          skip,
        }),
        deps.db.courierConnectionCheck.count({ where }),
      ]);
      return { rows, total, take, skip, historyAvailable: true };
    } catch (err) {
      // Before the additive migration is applied the table is absent; the UI
      // shows an empty history with a note instead of failing the page.
      deps.logger.warn(
        `[courier-connection] history read failed (is the courier_connection_checks migration applied?): ${
          (err as Error)?.message ?? err
        }`,
      );
      return { rows: [], total: 0, take, skip, historyAvailable: false };
    }
  }

  return { testConnection, listChecks };
}

export type ConnectionService = ReturnType<typeof createConnectionService>;

export const connectionService = createConnectionService();

/**
 * One history row per sync run (never per provider request). Called from the
 * sync engine's finally path; a missing table or any write error is logged and
 * swallowed so it can never fail a sync.
 */
export async function recordSyncRunCheck(params: {
  db: any;
  run: any;
  providerLabel: string;
  now?: () => Date;
  logger?: ConnectionLogger;
  credentialId?: string | null;
}): Promise<boolean> {
  const logger = params.logger ?? consoleLogger;
  const run = params.run;
  const status = String(run?.status ?? "");
  if (status === "CANCELLED") return true; // an operator action, not a provider verdict
  if (!run?.courierProviderId) return false;

  const environment = normalizeEnvironment(run.environment);
  const ok = status === "COMPLETED";
  const failure = ok ? null : classifyStoredFailure(run.lastError, params.providerLabel);
  const fetched = Number(run.totalFetched ?? 0);
  const created = Number(run.totalCreated ?? 0);
  const updated = Number(run.totalUpdated ?? 0);
  const deactivated = Number(run.totalDeactivated ?? 0);
  const failed = Number(run.totalFailed ?? 0);

  const message = ok
    ? `Sync completed: ${fetched} fetched, ${created} created, ${updated} updated, ${deactivated} deactivated.`
    : status === "RUNNING"
      ? "Sync run ended without recording a final status."
      : `${failure?.message ?? "Sync failed."} ${fetched} fetched, ${failed} failed.`;

  let credentialId: string | null = params.credentialId ?? null;
  if (params.credentialId === undefined) {
    try {
      const row = await params.db?.courierCredential?.findFirst?.({
        where: {
          courierProviderId: run.courierProviderId,
          vendorId: null,
          environment,
          isActive: true,
        },
        select: { id: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      credentialId = row?.id ?? null;
    } catch {
      credentialId = null;
    }
  }

  try {
    await params.db.courierConnectionCheck.create({
      data: {
        courierProviderId: run.courierProviderId,
        environment,
        credentialId,
        checkedAt: (params.now ?? (() => new Date()))(),
        trigger: "SYNC",
        step: null,
        ok,
        category: ok ? "OK" : failure?.category ?? "SERVER_ERROR",
        httpStatus: ok ? null : failure?.httpStatus ?? null,
        latencyMs: null,
        hostCalled: null,
        message: truncate(message),
        adminUserId: run.initiatedBy ?? null,
      },
    });
    return true;
  } catch (err) {
    logger.warn(
      `[courier-connection] sync history write failed (is the courier_connection_checks migration applied?): ${
        (err as Error)?.message ?? err
      }`,
    );
    return false;
  }
}
