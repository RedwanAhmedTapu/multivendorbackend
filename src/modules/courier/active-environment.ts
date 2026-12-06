// src/modules/courier/active-environment.ts
//
// ONE system-wide courier environment. Checkout quotes, stored-rate lookups,
// warehouse pickup mapping, booking, pickup and status polling all read this
// resolver, so an order is quoted, booked and tracked in the same environment.
//
// The admin "Viewing" switch (?env=) is unrelated: it only chooses which data
// the admin screens display. This module is the live system.
//
// Precedence (never defaults to PRODUCTION):
//   a. COURIER_BOOKING_ENV=sandbox on the server FORCES SANDBOX (rollout lock).
//      The DB can never lift it; the literal value "production" is ignored.
//   b. else the stored setting courier.active_environment = PRODUCTION → PRODUCTION
//   c. missing / empty / invalid / unreadable (any exception) → SANDBOX
//
// Storage is the existing platform_settings key/value table — no DDL. Code
// works with the row absent (resolves SANDBOX / DEFAULT).

import { prisma } from "../../config/prisma.ts";
import { isTestHarness } from "./rate-limit/rate-limit.service.ts";

export type ActiveEnvironment = "SANDBOX" | "PRODUCTION";
export type ActiveEnvironmentReason = "FORCED_BY_SERVER" | "SETTING" | "DEFAULT";

export const ACTIVE_ENVIRONMENT_SETTING_KEY = "courier.active_environment";
export const ACTIVE_ENVIRONMENT_AUDIT_ENTITY = "courier_active_environment";
export const PRODUCTION_CONFIRM_PHRASE = "PRODUCTION";

/** A switch must be visible to the next request quickly; 5 s is the ceiling. */
const CACHE_TTL_MS = 5_000;
const CONNECTION_CHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ActiveEnvironmentState {
  environment: ActiveEnvironment;
  reason: ActiveEnvironmentReason;
  /** COURIER_BOOKING_ENV=sandbox is set on this process. */
  forcedByServer: boolean;
  /** Raw stored setting (diagnostics only; null when absent/unreadable). */
  storedValue: string | null;
}

export type ActiveEnvironmentReader = (key: string) => Promise<{ value: string | null } | null>;

let settingsReader: ActiveEnvironmentReader | null = null;
let cached: { state: ActiveEnvironmentState; loadedAt: number } | null = null;

/** Test hook: swap the platform_settings read for an in-memory source. */
export function setActiveEnvironmentReaderForTests(reader: ActiveEnvironmentReader | null): void {
  settingsReader = reader;
  cached = null;
}

/** Test hook: forget the ≤5 s cache so the next read re-resolves. */
export function resetActiveEnvironmentCacheForTests(): void {
  cached = null;
}

/** Only the literal value "sandbox" binds (case/space insensitive). */
export function serverForcesSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COURIER_BOOKING_ENV?.trim().toLowerCase() === "sandbox";
}

export function normalizeActiveEnvironment(value: unknown): ActiveEnvironment | null {
  const upper = String(value ?? "").trim().toUpperCase();
  return upper === "SANDBOX" || upper === "PRODUCTION" ? (upper as ActiveEnvironment) : null;
}

function resolveFrom(forced: boolean, storedValue: string | null): ActiveEnvironmentState {
  if (forced) {
    return { environment: "SANDBOX", reason: "FORCED_BY_SERVER", forcedByServer: true, storedValue };
  }
  const stored = normalizeActiveEnvironment(storedValue);
  if (stored) {
    return { environment: stored, reason: "SETTING", forcedByServer: false, storedValue };
  }
  return { environment: "SANDBOX", reason: "DEFAULT", forcedByServer: false, storedValue };
}

/**
 * The live environment, cached for at most 5 s. A forced server flag is decided
 * without touching the database; an unreadable setting resolves SANDBOX.
 */
export async function getActiveEnvironment(
  options: { forceRefresh?: boolean } = {},
): Promise<ActiveEnvironmentState> {
  const forced = serverForcesSandbox();
  if (forced) {
    const state = resolveFrom(true, null);
    cached = { state, loadedAt: Date.now() };
    return state;
  }

  const now = Date.now();
  if (!options.forceRefresh && cached && now - cached.loadedAt < CACHE_TTL_MS) {
    return cached.state;
  }

  let storedValue: string | null = null;
  try {
    if (settingsReader) {
      storedValue = (await settingsReader(ACTIVE_ENVIRONMENT_SETTING_KEY))?.value ?? null;
    } else if (!isTestHarness()) {
      const row = await prisma.platformSettings.findUnique({
        where: { key: ACTIVE_ENVIRONMENT_SETTING_KEY },
      });
      storedValue = row?.value ?? null;
    }
  } catch {
    // A missing table/row or any DB error must resolve SANDBOX, never PRODUCTION.
    storedValue = null;
  }

  const state = resolveFrom(false, storedValue);
  cached = { state, loadedAt: now };
  return state;
}

/** Convenience for call sites that only need the value. */
export async function activeEnvironmentValue(): Promise<ActiveEnvironment> {
  return (await getActiveEnvironment()).environment;
}

// ==================== PRODUCTION READINESS ====================
// Plain-language checklist returned by the switch endpoint and the admin card.
// Every item must pass before the live system may run against PRODUCTION.

export type ReadinessKey =
  | "server_flag"
  | "credentials"
  | "connection"
  | "mapping"
  | "pickup";

export interface ReadinessItem {
  key: ReadinessKey;
  ok: boolean;
  /** Short plain-language title shown in the admin checklist. */
  label: string;
  /** Why it failed, or the positive evidence when it passed. */
  detail: string;
}

export interface ProductionReadiness {
  allowed: boolean;
  items: ReadinessItem[];
}

/** Minimal shape of the Prisma delegates the checklist reads (test fakes). */
type ReadinessDb = {
  courierProviders: { findMany: (args: any) => Promise<any[]> };
  courierCredential: { count: (args: any) => Promise<number> };
  courierConnectionCheck: { findFirst: (args: any) => Promise<any | null> };
  courierServicableAreas: { count: (args: any) => Promise<number> };
  warehouseCourierPickup: { count: (args: any) => Promise<number> };
};

export async function evaluateProductionReadiness(
  db: ReadinessDb = prisma as unknown as ReadinessDb,
  now: Date = new Date(),
): Promise<ProductionReadiness> {
  const items: ReadinessItem[] = [];
  const forced = serverForcesSandbox();
  items.push({
    key: "server_flag",
    ok: !forced,
    label: "The server is not locked to Sandbox",
    detail: forced
      ? "server flag COURIER_BOOKING_ENV=sandbox is set; remove it and restart first"
      : "COURIER_BOOKING_ENV does not force Sandbox",
  });

  const providers = await db.courierProviders.findMany({
    where: { isActive: true },
    select: { id: true, name: true },
  });

  const missingCredentials: string[] = [];
  for (const provider of providers) {
    const count = await db.courierCredential.count({
      where: {
        courierProviderId: provider.id,
        vendorId: null,
        environment: "PRODUCTION",
        isActive: true,
      },
    });
    if (count === 0) missingCredentials.push(provider.name);
  }
  items.push({
    key: "credentials",
    ok: missingCredentials.length === 0,
    label: "Every active provider has a PRODUCTION credential",
    detail: missingCredentials.length
      ? `Missing a PRODUCTION credential: ${missingCredentials.join(", ")}`
      : `${providers.length} active provider(s) configured`,
  });

  const checkProblems: string[] = [];
  for (const provider of providers) {
    const latest = await db.courierConnectionCheck.findFirst({
      where: { courierProviderId: provider.id, environment: "PRODUCTION" },
      orderBy: { checkedAt: "desc" },
    });
    if (!latest) {
      checkProblems.push(`${provider.name}: never tested`);
    } else if (!latest.ok) {
      checkProblems.push(`${provider.name}: last test failed`);
    } else if (now.getTime() - new Date(latest.checkedAt).getTime() > CONNECTION_CHECK_MAX_AGE_MS) {
      checkProblems.push(`${provider.name}: last test is older than 24 hours`);
    }
  }
  items.push({
    key: "connection",
    ok: checkProblems.length === 0,
    label: "Every provider passed a PRODUCTION connection test in the last 24 hours",
    detail: checkProblems.length
      ? checkProblems.join("; ")
      : "All providers tested OK within 24 hours",
  });

  const mappingCount = await db.courierServicableAreas.count({
    where: { environment: "PRODUCTION", isActive: true },
  });
  items.push({
    key: "mapping",
    ok: mappingCount > 0,
    label: "At least one PRODUCTION location mapping exists",
    detail: mappingCount > 0 ? `${mappingCount} PRODUCTION mapping(s)` : "No PRODUCTION location mappings exist",
  });

  const pickupCount = await db.warehouseCourierPickup.count({
    where: {
      status: "ACTIVE",
      courierCredential: { is: { environment: "PRODUCTION", vendorId: null } },
    },
  });
  items.push({
    key: "pickup",
    ok: pickupCount > 0,
    label: "At least one ACTIVE warehouse pickup store is mapped in PRODUCTION",
    detail: pickupCount > 0 ? `${pickupCount} active PRODUCTION pickup mapping(s)` : "No ACTIVE PRODUCTION pickup mappings exist",
  });

  return { allowed: items.every((item) => item.ok), items };
}

// ==================== SWITCH ====================

export class ActiveEnvironmentSwitchError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly checklist?: ReadinessItem[];
  constructor(code: string, message: string, statusCode = 400, checklist?: ReadinessItem[]) {
    super(message);
    this.name = "ActiveEnvironmentSwitchError";
    this.code = code;
    this.statusCode = statusCode;
    this.checklist = checklist;
  }
}

type SwitchDb = ReadinessDb & {
  courierSyncRun: { findFirst: (args: any) => Promise<any | null> };
  platformSettings: {
    findUnique: (args: any) => Promise<any | null>;
    upsert: (args: any) => Promise<any>;
  };
  auditLog: { create: (args: any) => Promise<any> };
  $transaction: (fn: (tx: any) => Promise<any>) => Promise<any>;
};

export interface SwitchActiveEnvironmentInput {
  environment: unknown;
  confirmPhrase?: unknown;
  actorId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface SwitchActiveEnvironmentResult {
  state: ActiveEnvironmentState;
  changed: boolean;
  previousEnvironment: ActiveEnvironment | null;
  auditId: string | null;
  readiness: ProductionReadiness | null;
}

/**
 * Switches the live environment. ADMIN only at the router. Switching to
 * PRODUCTION requires the exact phrase and a fully passing readiness
 * checklist; switching back to SANDBOX needs neither. The setting change and
 * its audit_logs row are written in the SAME transaction. Refused while a
 * location sync is RUNNING in the target environment.
 */
export async function switchActiveEnvironment(
  input: SwitchActiveEnvironmentInput,
  db: SwitchDb = prisma as unknown as SwitchDb,
  now: Date = new Date(),
): Promise<SwitchActiveEnvironmentResult> {
  const target = normalizeActiveEnvironment(input.environment);
  if (!target) {
    throw new ActiveEnvironmentSwitchError(
      "INVALID_ENVIRONMENT",
      "environment must be SANDBOX or PRODUCTION",
      400,
    );
  }

  let readiness: ProductionReadiness | null = null;
  if (target === "PRODUCTION") {
    if (input.confirmPhrase !== PRODUCTION_CONFIRM_PHRASE) {
      throw new ActiveEnvironmentSwitchError(
        "CONFIRM_PHRASE_REQUIRED",
        `Type ${PRODUCTION_CONFIRM_PHRASE} to switch the live system to PRODUCTION`,
        400,
      );
    }
    readiness = await evaluateProductionReadiness(db, now);
    if (!readiness.allowed) {
      const failed = readiness.items.filter((item) => !item.ok);
      throw new ActiveEnvironmentSwitchError(
        "READINESS_FAILED",
        `PRODUCTION is not ready: ${failed.map((item) => `${item.label} — ${item.detail}`).join("; ")}`,
        409,
        readiness.items,
      );
    }
  }

  const running = await db.courierSyncRun.findFirst({
    where: { status: "RUNNING", environment: target },
    select: { id: true },
  });
  if (running) {
    throw new ActiveEnvironmentSwitchError(
      "SYNC_RUNNING",
      `A ${target} location sync is still running; wait for it to finish before switching the live environment`,
      409,
    );
  }

  const committed = await db.$transaction(async (tx) => {
    const existing = await tx.platformSettings.findUnique({
      where: { key: ACTIVE_ENVIRONMENT_SETTING_KEY },
    });
    const previous = normalizeActiveEnvironment(existing?.value);
    if (previous === target) {
      return { changed: false, previousEnvironment: previous, auditId: null as string | null };
    }

    await tx.platformSettings.upsert({
      where: { key: ACTIVE_ENVIRONMENT_SETTING_KEY },
      create: {
        key: ACTIVE_ENVIRONMENT_SETTING_KEY,
        value: target,
        note: "Courier live environment — set by an admin; read by quotes, booking and tracking",
      },
      update: { value: target },
    });

    const audit = await tx.auditLog.create({
      data: {
        action: "COURIER_ACTIVE_ENVIRONMENT_CHANGED",
        entity: ACTIVE_ENVIRONMENT_AUDIT_ENTITY,
        entityId: ACTIVE_ENVIRONMENT_SETTING_KEY,
        oldData: { environment: previous },
        newData: { environment: target, reason: "SETTING" },
        userId: input.actorId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      },
    });

    return { changed: true, previousEnvironment: previous, auditId: String(audit?.id ?? "") || null };
  });

  cached = null;
  const state = await getActiveEnvironment({ forceRefresh: true });
  return { state, ...committed, readiness };
}

/** Newest first, for the small admin audit list under the Active environment card. */
export async function listActiveEnvironmentAudits(take = 10): Promise<any[]> {
  return prisma.auditLog.findMany({
    where: { entity: ACTIVE_ENVIRONMENT_AUDIT_ENTITY },
    orderBy: { createdAt: "desc" },
    take: Math.max(1, Math.min(50, take)),
  });
}
