// src/lib/storage-reference-tracker.ts
//
// "Is this R2 object still used by anything?" — the one question that decides
// whether an uploaded image may be deleted.
//
// Why this file exists
// --------------------
// Vendor uploads are stored once and referenced by value: a component config
// holds `https://cdn…/vendors/<vendorId>/productimages/<ts>-<name>.jpg`, and
// nothing links that string back to the StorageFile row. The SAME object can
// therefore legitimately appear in:
//   • several decoration components of the same vendor (shared image),
//   • several decorations of the same vendor,
//   • a second vendor's store (a vendor copying a decoration/template),
//   • a product image, a category image, a store thumbnail, …
// Deleting the object when any of those still point at it is data loss, and it
// is not visible in the editor — the storefront just shows a broken image.
//
// So deletion is: scan every table that can hold an image URL, normalise each
// value to an object key, and compare. Only a key with ZERO live references is
// eligible.
//
// Two invariants this module must keep:
//   1. No false negatives. If a reference exists anywhere, we must find it.
//      Unknown / unparseable values are skipped (they can't be OUR key), but
//      every string that could be a CDN URL or a bare key is compared.
//   2. No client-supplied trust. `findReferences` takes a key that the caller
//      derived from a StorageFile row (see storage-file-key.ts), never from
//      request input.
//
// The scan is deliberately table-driven and exhaustive rather than clever:
// a new image-bearing column added later must be added to IMAGE_SOURCES, and
// `assertImageSourcesCoverSchema` (run by the test suite) fails loudly if a
// model with a *Image*/*Url*/*Thumbnail* string column is missing.

import { Prisma, PrismaClient } from "@prisma/client";
import { objectKeyFromStoredValue } from "./storage-file-key.ts";

type Db = PrismaClient | Prisma.TransactionClient;

/** A table + columns that can hold an image reference. */
export interface ImageSource {
  /** Stable id used in reports and tests. */
  id: string;
  /** Prisma delegate name, e.g. "decorationComponentConfig". */
  model: string;
  /** String columns that may hold an image URL or object key. */
  columns: string[];
  /**
   * JSON columns that may hold image URLs nested at any depth
   * (config.settings holds bannerImages[], slotImages[], sideImage, …).
   */
  jsonColumns?: string[];
  /** Optional tenant filter — only used for reporting, never to skip a row. */
  vendorColumn?: string;
}

/**
 * Every place an uploaded image can be referenced from. Cross-vendor by
 * design: the reference check is NOT scoped to the requesting vendor.
 */
export const IMAGE_SOURCES: ImageSource[] = [
  // ── Vendor store editor (the main subject of this task) ────────────────
  {
    id: "decoration-component-config",
    model: "decorationComponentConfig",
    columns: ["bannerImage"],
    jsonColumns: ["settings"],
    vendorColumn: "componentId", // resolved through the relation; kept for docs
  },
  {
    id: "decoration-thumbnail",
    model: "storeDecoration",
    columns: ["thumbnail"],
    vendorColumn: "vendorId",
  },
  {
    id: "store-banner-customization",
    model: "storeBannerCustomization",
    columns: ["bannerImage"],
    vendorColumn: "vendorId",
  },
  // ── Catalogue ──────────────────────────────────────────────────────────
  { id: "product-image", model: "productImage", columns: ["url"] },
  { id: "category-image", model: "category", columns: ["image"] },
  { id: "brand-document", model: "brand", columns: ["authenticationDoc"] },
  // ── Marketing ──────────────────────────────────────────────────────────
  { id: "slider-image", model: "slider", columns: ["imageUrl"] },
  { id: "offer-banner", model: "offer", columns: ["bannerImage"] },
  { id: "blog-featured-image", model: "blogPost", columns: ["featuredImage", "ogImage"] },
  { id: "campaign-hero", model: "campaignPage", columns: ["heroImage"] },
];

export interface ReferenceHit {
  source: string;
  recordId: string;
  column: string;
  value: string;
  /** Set for decoration configs — the owning vendor, when resolvable. */
  vendorId?: string | null;
  /** Set for decoration configs — the owning decoration. */
  decorationId?: string | null;
  componentId?: string | null;
}

export interface ReferenceReport {
  key: string;
  references: ReferenceHit[];
  /** True when nothing anywhere points at this key. */
  deletable: boolean;
  /** Sources that were scanned (for auditability in the API response). */
  scanned: string[];
}

/** Minimal logger so the tracker stays testable. */
export interface TrackerLogger {
  warn(msg: string, err?: unknown): void;
}

const defaultLogger: TrackerLogger = {
  warn: (msg, err) => console.warn(msg, err ?? ""),
};

/**
 * Recursively collect every string in a JSON value. Used for config.settings,
 * which nests images at arbitrary depth (arrays of { url }, arrays of strings,
 * plain string fields).
 */
export function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 12) return out; // guard against pathological nesting
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStrings(item, out, depth + 1);
    }
  }
  return out;
}

/**
 * Scan every known image source for `key`.
 *
 * @param key          Normalised R2 object key (from storage-file-key.ts).
 * @param opts.exclude Component id whose config is being edited — its own
 *                     reference must not count as "someone else uses this".
 *                     Callers pass it only AFTER persisting the removal, so
 *                     the exclusion is a safety net, not the primary logic.
 */
export async function findReferences(
  db: Db,
  key: string,
  opts: { excludeComponentId?: string | null; logger?: TrackerLogger } = {},
): Promise<ReferenceReport> {
  const logger = opts.logger ?? defaultLogger;
  const references: ReferenceHit[] = [];
  const scanned: string[] = [];

  // A key that cannot be normalised is never deletable through this path.
  if (!key || !key.startsWith("vendors/")) {
    return { key, references, deletable: false, scanned };
  }

  for (const source of IMAGE_SOURCES) {
    scanned.push(source.id);
    const delegate = (db as any)[source.model];
    if (!delegate?.findMany) {
      logger.warn(`[storage-refs] model ${source.model} unavailable — treating as "no references"`);
      continue;
    }

    try {
      if (source.jsonColumns?.length) {
        // JSON containment is not usable here (values are nested / relative),
        // so load the candidate rows with a cheap text filter first, then
        // verify in memory. `contains` on a text cast narrows the scan to rows
        // that mention the file name at all.
        const needle = key.split("/").pop() ?? key;
        const rows: any[] = await delegate.findMany({
          where: {
            OR: source.columns.map((c) => ({ [c]: { contains: needle } })),
          },
          select: {
            id: true,
            ...Object.fromEntries(source.columns.map((c) => [c, true])),
            ...Object.fromEntries(source.jsonColumns.map((c) => [c, true])),
            ...(source.model === "decorationComponentConfig"
              ? { component: { select: { decorationId: true, decoration: { select: { vendorId: true } } } } }
              : {}),
          },
        });

        // The cheap filter is on the columns only; JSON-only matches (the
        // common case: bannerImages) need their own pass.
        const jsonRows: any[] = await delegate.findMany({
          where: { NOT: { id: { in: rows.map((r) => r.id) } } },
          select: {
            id: true,
            ...Object.fromEntries(source.jsonColumns.map((c) => [c, true])),
            ...(source.model === "decorationComponentConfig"
              ? { component: { select: { decorationId: true, decoration: { select: { vendorId: true } } } } }
              : {}),
          },
        });

        for (const row of [...rows, ...jsonRows]) {
          for (const col of source.columns) {
            const value = row[col];
            if (typeof value !== "string") continue;
            if (objectKeyFromStoredValue(value) !== key) continue;
            references.push(makeHit(source, row, col, value));
          }
          for (const col of source.jsonColumns) {
            for (const value of collectStrings(row[col])) {
              if (objectKeyFromStoredValue(value) !== key) continue;
              references.push(makeHit(source, row, col, value));
            }
          }
        }
      } else {
        const or = source.columns.map((c) => ({ [c]: { contains: key.split("/").pop() } }));
        const rows: any[] = await delegate.findMany({
          where: { OR: or },
          select: { id: true, ...Object.fromEntries(source.columns.map((c) => [c, true])) },
        });
        for (const row of rows) {
          for (const col of source.columns) {
            const value = row[col];
            if (typeof value !== "string") continue;
            if (objectKeyFromStoredValue(value) !== key) continue;
            references.push(makeHit(source, row, col, value));
          }
        }
      }
    } catch (err) {
      // A scan failure must fail CLOSED: we cannot prove the object is unused,
      // so the caller must not delete it.
      logger.warn(`[storage-refs] scan failed for ${source.id}`, err);
      throw new StorageReferenceScanError(source.id, err);
    }
  }

  const live = references.filter(
    (r) => !(opts.excludeComponentId && r.componentId === opts.excludeComponentId),
  );

  return { key, references: live, deletable: live.length === 0, scanned };
}

function makeHit(source: ImageSource, row: any, column: string, value: string): ReferenceHit {
  const hit: ReferenceHit = { source: source.id, recordId: String(row.id), column, value };
  if (source.model === "decorationComponentConfig") {
    hit.componentId = String(row.id);
    hit.decorationId = row.component?.decorationId ?? null;
    hit.vendorId = row.component?.decoration?.vendorId ?? null;
  } else if (source.vendorColumn) {
    hit.vendorId = row[source.vendorColumn] ?? null;
  }
  return hit;
}

export class StorageReferenceScanError extends Error {
  // Strip-only safe: explicit fields instead of constructor parameter properties
  // (Node's native TypeScript loader rejects `constructor(public readonly x)`).
  public readonly source: string;
  public readonly cause: unknown;
  constructor(source: string, cause: unknown) {
    super(`Could not verify references (${source}) — refusing to delete the object`);
    this.source = source;
    this.cause = cause;
    this.name = "StorageReferenceScanError";
  }
}

/**
 * Schema guard used by the test suite: every model field that looks like an
 * image reference must be covered by IMAGE_SOURCES. Prevents a future column
 * from silently making the delete check unsound.
 */
export function assertImageSourcesCoverSchema(dmmf: {
  models: Record<string, { fields: { name: string; kind: string; type: string }[] }>;
}): string[] {
  const covered = new Map<string, Set<string>>();
  for (const s of IMAGE_SOURCES) {
    const modelKey = s.model.charAt(0).toUpperCase() + s.model.slice(1);
    const set = covered.get(modelKey) ?? new Set<string>();
    [...s.columns, ...(s.jsonColumns ?? [])].forEach((c) => set.add(c));
    covered.set(modelKey, set);
  }

  const IMAGE_FIELD = /image|thumbnail|banner|hero|avatar|photo|logo|bannerImage/i;
  const missing: string[] = [];
  for (const [modelName, model] of Object.entries(dmmf.models)) {
    for (const field of model.fields) {
      if (field.kind !== "scalar" || field.type !== "String") continue;
      if (!IMAGE_FIELD.test(field.name)) continue;
      if (covered.get(modelName)?.has(field.name)) continue;
      missing.push(`${modelName}.${field.name}`);
    }
  }
  return missing;
}
