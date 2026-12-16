// src/modules/courier/sync/sync.types.ts
//
// Types and error classes for the durable sync engine. The engine talks to a
// narrow structural view of Prisma (`SyncDb`) so every behaviour below is
// testable without a database.

export type CourierSyncType = "LOCATIONS" | "STORES";

export type CourierSyncStatus = "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "PARTIAL";

export interface SyncCounters {
  fetched: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  deactivated: number;
}

export const emptyCounters = (): SyncCounters => ({
  fetched: 0,
  created: 0,
  updated: 0,
  unchanged: 0,
  failed: 0,
  deactivated: 0,
});

export interface SyncLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

export interface SyncBatchError {
  externalId: string;
  message: string;
}

/**
 * Structural subset of PrismaClient used by the engine. Kept intentionally
 * loose: tests provide in-memory implementations, production passes `prisma`.
 */
export interface SyncDb {
  courierSyncRun: {
    create(args: { data: Record<string, any> }): Promise<any>;
    findUnique(args: { where: Record<string, any> }): Promise<any>;
    findFirst(args: { where: Record<string, any>; orderBy?: any }): Promise<any>;
    findMany(args: { where?: Record<string, any>; orderBy?: any; take?: number; skip?: number }): Promise<any[]>;
    update(args: { where: Record<string, any>; data: Record<string, any> }): Promise<any>;
    updateMany(args: {
      where: Record<string, any>;
      data: Record<string, any>;
    }): Promise<{ count: number }>;
  };
  courierSyncBatch: {
    create(args: { data: Record<string, any> }): Promise<any>;
    update(args: { where: Record<string, any>; data: Record<string, any> }): Promise<any>;
    updateMany(args: {
      where: Record<string, any>;
      data: Record<string, any>;
    }): Promise<{ count: number }>;
    findFirst(args: { where: Record<string, any>; orderBy?: any }): Promise<any>;
    findMany(args: { where?: Record<string, any>; orderBy?: any; take?: number }): Promise<any[]>;
  };
  courierProviderLocation: {
    findUnique(args: { where: Record<string, any> }): Promise<any>;
    findMany(args: {
      where?: Record<string, any>;
      orderBy?: any;
      take?: number;
      skip?: number;
      select?: Record<string, any>;
    }): Promise<any[]>;
    create(args: { data: Record<string, any> }): Promise<any>;
    update(args: { where: Record<string, any>; data: Record<string, any> }): Promise<any>;
    updateMany(args: {
      where: Record<string, any>;
      data: Record<string, any>;
    }): Promise<{ count: number }>;
    count(args?: { where?: Record<string, any> }): Promise<number>;
  };
  courierProviders: {
    findUnique(args: { where: Record<string, any> }): Promise<any>;
    findFirst(args: { where: Record<string, any> }): Promise<any>;
    findMany(args?: { where?: Record<string, any>; orderBy?: any }): Promise<any[]>;
  };
  /** Optional: present on the real Prisma client, omitted by older fakes.
   *  Used only for the per-run connection-history row. */
  courierCredential?: {
    findFirst(args: {
      where: Record<string, any>;
      select?: Record<string, any>;
      orderBy?: any;
    }): Promise<any>;
  };
  courierConnectionCheck?: {
    create(args: { data: Record<string, any> }): Promise<any>;
  };
}

export class SyncConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "SYNC_ALREADY_RUNNING";
  readonly runId: string;
  constructor(runId: string, message?: string) {
    super(message ?? `A sync for this provider and resource is already running (run ${runId})`);
    this.name = "SyncConflictError";
    this.runId = runId;
  }
}

export class SyncEndpointGuardError extends Error {
  readonly statusCode = 400;
  readonly code = "SYNC_ENDPOINT_NOT_SANDBOX";
  constructor(message: string) {
    super(message);
    this.name = "SyncEndpointGuardError";
  }
}

export class SyncRunNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "SYNC_RUN_NOT_FOUND";
  constructor(id: string) {
    super(`Sync run ${id} not found`);
    this.name = "SyncRunNotFoundError";
  }
}

export class SyncRunNotResumableError extends Error {
  readonly statusCode = 409;
  readonly code = "SYNC_RUN_NOT_RESUMABLE";
  constructor(id: string, status: string) {
    super(`Sync run ${id} cannot be resumed (status ${status})`);
    this.name = "SyncRunNotResumableError";
  }
}

export class UnknownProviderAdapterError extends Error {
  readonly statusCode = 400;
  readonly code = "NO_PROVIDER_ADAPTER";
  constructor(slug: string) {
    super(`No courier adapter is registered for provider "${slug}"`);
    this.name = "UnknownProviderAdapterError";
  }
}

/** The caller-supplied sync options are malformed (e.g. cityIds). */
export class SyncOptionsInvalidError extends Error {
  readonly statusCode = 400;
  readonly code = "SYNC_OPTIONS_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "SyncOptionsInvalidError";
  }
}
