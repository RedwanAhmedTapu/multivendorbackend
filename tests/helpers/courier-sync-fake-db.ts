// tests/helpers/courier-sync-fake-db.ts
//
// In-memory Prisma stand-in for the courier sync engine. Implements only the
// subset the engine uses: create/findUnique/findFirst/findMany/update/
// updateMany/count with equality, {not}, {equals}, {contains}, OR and
// composite-unique keys.

export interface FakeDbState {
  providers: any[];
  locations: any[];
  runs: any[];
  batches: any[];
  serviceableAreas: any[];
  pricingRules: any[];
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${++seq}`;

function get(row: any, key: string): any {
  if (key in row) return row[key];
  return undefined;
}

export function matchesWhere(row: any, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === "AND") {
      if (!(cond as any[]).every((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(cond as any[]).some((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key.includes("_") && cond && typeof cond === "object" && !Array.isArray(cond)) {
      // composite unique key, e.g. courierProviderId_externalId
      if (!matchesWhere(row, cond)) return false;
      continue;
    }
    const value = get(row, key) ?? null;
    if (cond === null) {
      if (value !== null) return false;
      continue;
    }
    if (typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as any;
      if ("equals" in c) {
        const eq = c.equals ?? null;
        if (eq === null ? value !== null : value !== eq) return false;
      }
      if ("not" in c) {
        const n = c.not ?? null;
        if (n === null ? value === null : value === n) return false;
      }
      if ("contains" in c) {
        const hay = String(value ?? "").toLowerCase();
        if (!hay.includes(String(c.contains).toLowerCase())) return false;
      }
      if ("in" in c) {
        if (!(c.in as any[]).includes(value)) return false;
      }
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

function sortBy(rows: any[], orderBy: any): any[] {
  if (!orderBy) return rows;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      for (const [key, dir] of Object.entries(clause as Record<string, any>)) {
        const av = a[key];
        const bv = b[key];
        if (av === bv) continue;
        if (av === null || av === undefined) return dir === "desc" ? 1 : -1;
        if (bv === null || bv === undefined) return dir === "desc" ? -1 : 1;
        if (av < bv) return dir === "desc" ? 1 : -1;
        if (av > bv) return dir === "desc" ? -1 : 1;
      }
    }
    return 0;
  });
}

export function createFakeSyncDb(seed?: Partial<FakeDbState>) {
  const state: FakeDbState = {
    providers: seed?.providers ?? [],
    locations: seed?.locations ?? [],
    runs: seed?.runs ?? [],
    batches: seed?.batches ?? [],
    serviceableAreas: seed?.serviceableAreas ?? [],
    pricingRules: seed?.pricingRules ?? [],
  };

  const delegate = (collection: keyof FakeDbState, prefix: string) => ({
    async create({ data }: { data: any }) {
      const row = {
        id: data.id ?? nextId(prefix),
        createdAt: data.createdAt ?? new Date(),
        updatedAt: data.updatedAt ?? new Date(),
        ...data,
      };
      // Prisma returns null for an unset nullable column; mirror that.
      if (collection === "runs" && row.currentCheckpoint === undefined) {
        row.currentCheckpoint = null;
      }
      (state[collection] as any[]).push(row);
      return { ...row };
    },
    async findUnique({ where }: { where: any }) {
      const row = (state[collection] as any[]).find((r) => matchesWhere(r, where));
      return row ? { ...row } : null;
    },
    async findFirst({ where, orderBy }: { where: any; orderBy?: any }) {
      const rows = sortBy(
        (state[collection] as any[]).filter((r) => matchesWhere(r, where)),
        orderBy,
      );
      return rows[0] ? { ...rows[0] } : null;
    },
    async findMany({ where, orderBy, take, skip }: any = {}) {
      let rows = sortBy(
        (state[collection] as any[]).filter((r) => matchesWhere(r, where)),
        orderBy,
      );
      if (skip) rows = rows.slice(skip);
      if (take) rows = rows.slice(0, take);
      return rows.map((r) => ({ ...r }));
    },
    async update({ where, data }: { where: any; data: any }) {
      const row = (state[collection] as any[]).find((r) => matchesWhere(r, where));
      if (!row) throw new Error(`record not found for update in ${collection}`);
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    },
    async updateMany({ where, data }: { where: any; data: any }) {
      const rows = (state[collection] as any[]).filter((r) => matchesWhere(r, where));
      for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
      return { count: rows.length };
    },
    async count({ where }: any = {}) {
      return (state[collection] as any[]).filter((r) => matchesWhere(r, where)).length;
    },
  });

  const db: any = {
    courierProviders: delegate("providers", "prov"),
    courierSyncRun: delegate("runs", "run"),
    courierSyncBatch: delegate("batches", "batch"),
    courierProviderLocation: delegate("locations", "loc"),
    courierServicableAreas: delegate("serviceableAreas", "area"),
    courierPricingRules: delegate("pricingRules", "rule"),
  };

  return { db, state };
}

export function makeProvider(overrides: Record<string, any> = {}) {
  const slug = overrides.slug ?? "pathao";
  return {
    id: nextId("prov"),
    slug,
    name: "Pathao",
    displayName: "Pathao",
    isActive: true,
    priority: 100,
    supportsWebhook: false,
    sandboxBaseUrl:
      slug === "redx"
        ? "https://sandbox.redx.com.bd/v1.0.0-beta"
        : "https://courier-api-sandbox.pathao.com",
    productionBaseUrl:
      slug === "redx" ? "https://openapi.redx.com.bd/v1.0.0-beta" : "https://api-hermes.pathao.com",
    ...overrides,
  };
}

export function makeRun(overrides: Record<string, any> = {}) {
  return {
    id: nextId("run"),
    status: "RUNNING",
    resumable: true,
    environment: "SANDBOX",
    totalFetched: 0,
    totalCreated: 0,
    totalUpdated: 0,
    totalUnchanged: 0,
    totalFailed: 0,
    totalDeactivated: 0,
    currentCheckpoint: null,
    lastError: null,
    startedAt: new Date(),
    ...overrides,
  };
}

export function makeAdapter(
  slug: string,
  pages: Array<{ items: any[]; nextCheckpoint: any }>,
  opts: { capabilities?: Record<string, any>; onPage?: (i: number) => void } = {},
) {
  let calls = 0;
  return {
    slug,
    displayName: slug,
    capabilities: {
      supportsLocationSync: true,
      supportsStoreSync: true,
      supportsLiveQuote: true,
      supportsPricingRules: true,
      supportsBooking: true,
      supportsTracking: true,
      supportsWebhook: true,
      supportsCancellation: false,
      supportsReturnShipment: false,
      locationSyncStrategy: "FULL_ONLY",
      locationPagination: "PAGE",
      locationIdentity: "STABLE_PROVIDER_ID",
      ...opts.capabilities,
    },
    async fetchLocationPage({ checkpoint }: any = {}) {
      // Real adapters page from the checkpoint, so a second run replays page 1.
      const index = Math.max(0, Math.min(Number(checkpoint?.page ?? 1) - 1, pages.length - 1));
      calls += 1;
      opts.onPage?.(index);
      return pages[index];
    },
    get calls() {
      return calls;
    },
  };
}

export function location(externalId: string, name = `Area ${externalId}`) {
  return {
    externalId,
    level: "THANA",
    name,
    areaName: name,
    homeDeliveryAvailable: true,
    pickupAvailable: false,
  };
}
