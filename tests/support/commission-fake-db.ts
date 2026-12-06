// tests/support/commission-fake-db.ts
//
// In-memory delegates for the commission module. Extends the shared agent
// fake table with the three things commission code relies on:
//   - composite-unique where keys (vendorId_categoryId, ruleId_categoryId)
//   - deleteMany
//   - orderBy (stable sort before findMany slices)
// Install with installCommissionFakeDb(); restore afterwards.

import { prisma } from "../../src/config/prisma.ts";
import { makeTable, type FakeTable } from "./agent-fake-db.ts";

type Row = Record<string, any>;

const COMPOSITES: Record<string, string[]> = {
  vendorId_categoryId: ["vendorId", "categoryId"],
  ruleId_categoryId: ["ruleId", "categoryId"],
};

function normalizeWhere(where: any): any {
  if (!where || typeof where !== "object") return where;
  const out: any = { ...where };
  for (const [key, fields] of Object.entries(COMPOSITES)) {
    const composite = out[key];
    if (!composite || typeof composite !== "object") continue;
    delete out[key];
    for (const field of fields) out[field] = composite[field] ?? null;
  }
  return out;
}

function cmp(a: any, b: any): number {
  const toNum = (v: any) => (v instanceof Date ? v.getTime() : typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : v);
  const av = toNum(a);
  const bv = toNum(b);
  if (av === bv) return 0;
  return av > bv ? 1 : -1;
}

function sortRows(rows: Row[], orderBy: any) {
  if (!orderBy || !rows.length) return;
  const keys = Array.isArray(orderBy) ? orderBy : [orderBy];
  rows.sort((a, b) => {
    for (const entry of keys) {
      for (const [key, dir] of Object.entries(entry)) {
        const factor = String(dir).toLowerCase() === "desc" ? -1 : 1;
        const res = cmp(a[key], b[key]);
        if (res !== 0) return res * factor;
      }
    }
    return 0;
  });
}

export function makeCommissionTable(name: string, opts: Parameters<typeof makeTable>[1] = {}): FakeTable {
  const table = makeTable(name, opts);
  const original = {
    findUnique: table.findUnique.bind(table),
    findFirst: table.findFirst.bind(table),
    findMany: table.findMany.bind(table),
    count: table.count.bind(table),
    create: table.create.bind(table),
    update: table.update.bind(table),
    upsert: table.upsert.bind(table),
    updateMany: table.updateMany.bind(table),
    delete: table.delete.bind(table),
  };
  table.findUnique = (args: any = {}) => original.findUnique({ ...args, where: normalizeWhere(args.where) });
  table.findFirst = (args: any = {}) => {
    // orderBy + findFirst: sort the backing rows first (matches, then take 1).
    if (args.orderBy) sortRows(table.rows, args.orderBy);
    return original.findFirst({ ...args, where: normalizeWhere(args.where) });
  };
  table.findMany = (args: any = {}) => {
    if (args.orderBy) sortRows(table.rows, args.orderBy);
    return original.findMany({ ...args, where: normalizeWhere(args.where) });
  };
  table.count = (args: any = {}) => original.count({ ...args, where: normalizeWhere(args.where) });
  table.update = (args: any = {}) => original.update({ ...args, where: normalizeWhere(args.where) });
  table.upsert = (args: any = {}) => original.upsert({ ...args, where: normalizeWhere(args.where) });
  table.delete = (args: any = {}) => original.delete({ ...args, where: normalizeWhere(args.where) });
  (table as any).create = original.create;
  (table as any).updateMany = original.updateMany;
  (table as any).deleteMany = async ({ where }: any = {}) => {
    const normalized = normalizeWhere(where);
    const keep: Row[] = [];
    const removed: Row[] = [];
    for (const row of table.rows) {
      const hit = Object.entries(normalized ?? {}).every(([key, cond]) => {
        if (cond === null) return row[key] === null || row[key] === undefined;
        if (typeof cond === "object") return true; // unused in deleteMany tests
        return row[key] === cond;
      });
      (hit ? removed : keep).push(row);
    }
    table.rows.splice(0, table.rows.length, ...keep);
    return { count: removed.length };
  };
  return table;
}

export function makeCommissionFakeDb() {
  const db: any = {
    platformSettings: makeCommissionTable("platformSetting"),
    category: makeCommissionTable("category"),
    categoryCommission: makeCommissionTable("categoryCommission", { unique: ["categoryId"] }),
    vendor: makeCommissionTable("vendor", { defaults: () => ({ status: "ACTIVE", currentCommissionRate: 0 }) }),
    vendorCommission: makeCommissionTable("vendorCommission", { defaults: () => ({ categoryId: null, note: null, source: "MANUAL" }) }),
    vendorCommissionAdjustment: makeCommissionTable("vendorCommissionAdjustment"),
    commissionRateHistory: makeCommissionTable("commissionRateHistory"),
    auditLog: makeCommissionTable("auditLog"),
    vendorBadge: makeCommissionTable("vendorBadge", { defaults: () => ({ isActive: true, priority: 0 }) }),
    vendorBadgeAssignment: makeCommissionTable("vendorBadgeAssignment"),
    badgeCommissionRule: makeCommissionTable("badgeCommissionRule", { defaults: () => ({ isActive: true, priority: 0, conditions: null, mode: "AUTOMATIC", discountType: "FIXED_POINTS", discountValue: 0, lastRecalculatedAt: null }) }),
    badgeCategoryOverride: makeCommissionTable("badgeCategoryOverride"),
    vendorOrder: makeCommissionTable("vendorOrder"),
    review: makeCommissionTable("review"),
  };
  db.$transaction = async (fn: any) => fn(db);
  db.$executeRaw = async () => 0;
  return db;
}

/** Points the shared Prisma client's delegates at a fresh fake store. */
export function installCommissionFakeDb() {
  const fake = makeCommissionFakeDb();
  const saved = new Map<string, any>();
  for (const key of Object.keys(fake)) {
    saved.set(key, (prisma as any)[key]);
    (prisma as any)[key] = fake[key];
  }
  return {
    db: fake,
    restore() {
      for (const [key, value] of saved) (prisma as any)[key] = value;
    },
  };
}

export function seedCommissionBase(db: any) {
  const now = new Date("2026-11-01T00:00:00Z");
  const settings = (key: string, value: string, id: string) => ({
    id,
    key,
    value,
    note: null,
    createdAt: now,
    updatedAt: now,
  });
  db.platformSettings.rows.push(
    settings("commission_default_rate", "10", "PS_DEFAULT"),
    settings("commission_vat_rate", "same_as_line_tax", "PS_VAT"),
  );
  db.category.rows.push(
    { id: "ROOT", name: "Electronics", parentId: null, createdAt: now },
    { id: "PHONES", name: "Phones", parentId: "ROOT", createdAt: now },
    { id: "SMART", name: "Smartphones", parentId: "PHONES", createdAt: now },
    { id: "FEATURE", name: "Feature Phones", parentId: "PHONES", createdAt: now },
    { id: "DUP_PHONES", name: "Phones", parentId: "ROOT", createdAt: now },
    { id: "HOME", name: "Home", parentId: null, createdAt: now },
    { id: "KITCHEN", name: "Kitchen", parentId: "HOME", createdAt: now },
    { id: "COOKWARE", name: "Cookware", parentId: "KITCHEN", createdAt: now },
    { id: "APPLIANCE", name: "Appliances", parentId: "KITCHEN", createdAt: now },
  );
  db.vendor.rows.push(
    { id: "V1", storeName: "Store One", email: "v1@example.com", status: "ACTIVE", currentCommissionRate: 0, createdAt: now },
    { id: "V2", storeName: "Store Two", email: "v2@example.com", status: "ACTIVE", currentCommissionRate: 0, createdAt: now },
  );
  db.vendorBadge.rows.push({ id: "B1", name: "Gold Vendor", priority: 1, isActive: true, createdAt: now });
  db.vendorBadgeAssignment.rows.push({ id: "BA1", vendorId: "V1", badgeId: "B1", mode: "MANUAL", validFrom: now, validTo: null, createdAt: now });
  db.badgeCommissionRule.rows.push({
    id: "BR1",
    badgeId: "B1",
    mode: "AUTOMATIC",
    baseRate: 0,
    discountType: "FIXED_POINTS",
    discountValue: 5,
    priority: 0,
    conditions: null,
    isActive: true,
    lastRecalculatedAt: null,
    createdAt: now,
  });
  return now;
}
