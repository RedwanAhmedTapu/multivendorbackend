// src/modules/try-on/eligibility.ts
//
// Decides whether a product page shows the try-on icon and which provider /
// cost / type apply. The public /config endpoint and POST /reservations share
// this resolver so the icon can never appear for a product the API would
// reject (and vice versa).
//
// Rule (design §5.2): global type enabled AND nearest category-chain
// CategoryTryOnConfig enabled AND a READY product asset of the required type
// AND the vendor's virtual_try_on entitlement allowed.

import type { TryOnType } from "./providers/adapter.ts";

export interface CategoryTryOnConfigRow {
  id: string;
  categoryId: string;
  enabled: boolean;
  tryOnType: string;
  providerId: string | null;
  fallbackProviderId: string | null;
  freeTriesPerMonth: number | null;
  assetPolicy: unknown;
}

export interface ProductAssetRow {
  id: string;
  productId: string;
  assetType: string;
  status: string;
  meta: unknown;
}

export interface EligibilityDb {
  product: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<any>;
  };
  category: {
    findUnique(args: { where: { id: string }; select?: Record<string, unknown> }): Promise<any>;
    findMany?(args?: unknown): Promise<any[]>;
  };
  categoryTryOnConfig: {
    findMany(args: { where: { categoryId: { in: string[] } } }): Promise<CategoryTryOnConfigRow[]>;
  };
  productTryOnAsset: {
    findMany(args: { where: Record<string, unknown>; select?: Record<string, unknown> }): Promise<ProductAssetRow[]>;
  };
}

export interface EntitlementLike {
  allowed: boolean;
  granted: boolean;
  reason: string | null;
  monitor: boolean;
  limits: Record<string, number | boolean | null>;
}

export interface TryOnEligibility {
  enabled: boolean;
  reason: string | null; // machine-readable cause when disabled
  tryOnType: TryOnType | null;
  costCredits: number;
  providerId: string | null;
  fallbackProviderId: string | null;
  categoryConfig: CategoryTryOnConfigRow | null;
  vendorId: string | null;
  assets: ProductAssetRow[];
  entitlement: EntitlementLike | null;
}

/** product.categoryId + all ancestors, nearest first. */
export async function categoryChain(db: EligibilityDb, categoryId: string | null): Promise<string[]> {
  const chain: string[] = [];
  let cursor = categoryId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor) && chain.length < 20) {
    seen.add(cursor);
    chain.push(cursor);
    const cat = await db.category.findUnique({ where: { id: cursor }, select: { parentId: true } });
    cursor = cat?.parentId ?? null;
  }
  return chain;
}

function requiredAssetTypes(policy: unknown, tryOnType: string): string[] {
  const p = (policy && typeof policy === "object" ? policy : {}) as { required?: unknown };
  if (Array.isArray(p.required) && p.required.every((x) => typeof x === "string")) return p.required as string[];
  return tryOnType === "APPAREL" ? ["GARMENT_IMAGE"] : [];
}

export async function resolveEligibility(
  db: EligibilityDb,
  args: {
    productId: string;
    enabledTypes: string[];
    costFor: (type: string) => number;
    entitlementFor: (vendorId: string) => Promise<EntitlementLike>;
  }
): Promise<TryOnEligibility> {
  const empty = (reason: string, extra: Partial<TryOnEligibility> = {}): TryOnEligibility => ({
    enabled: false,
    reason,
    tryOnType: null,
    costCredits: 0,
    providerId: null,
    fallbackProviderId: null,
    categoryConfig: null,
    vendorId: null,
    assets: [],
    entitlement: null,
    ...extra,
  });

  const product = await db.product.findUnique({
    where: { id: args.productId },
    select: { id: true, vendorId: true, categoryId: true, deletedAt: true },
  });
  if (!product || product.deletedAt) return empty("PRODUCT_NOT_FOUND");

  const chain = await categoryChain(db, product.categoryId ?? null);
  const configs = chain.length
    ? await db.categoryTryOnConfig.findMany({ where: { categoryId: { in: chain } } })
    : [];
  // Nearest ancestor wins: chain is ordered product-category → root.
  const byCategory = new Map(configs.map((c) => [c.categoryId, c]));
  const categoryConfig = chain.map((id) => byCategory.get(id)).find((c) => c && c.enabled) ?? null;
  if (!categoryConfig) return empty("CATEGORY_DISABLED", { vendorId: product.vendorId });

  const tryOnType = categoryConfig.tryOnType as TryOnType;
  if (!args.enabledTypes.includes(tryOnType)) return empty("TYPE_DISABLED", { vendorId: product.vendorId, categoryConfig });

  const required = requiredAssetTypes(categoryConfig.assetPolicy, tryOnType);
  const assets = required.length
    ? await db.productTryOnAsset.findMany({
        where: { productId: product.id, assetType: { in: required }, status: "READY" },
        select: { id: true, productId: true, assetType: true, status: true, meta: true },
      })
    : [];
  const haveTypes = new Set(assets.map((a) => a.assetType));
  if (required.some((t) => !haveTypes.has(t))) {
    return empty("ASSET_MISSING", { vendorId: product.vendorId, categoryConfig, tryOnType, assets });
  }

  const entitlement = await args.entitlementFor(product.vendorId);
  if (!entitlement.allowed) {
    return empty(entitlement.reason ?? "FEATURE_NOT_IN_PLAN", { vendorId: product.vendorId, categoryConfig, tryOnType, assets, entitlement });
  }

  return {
    enabled: true,
    reason: null,
    tryOnType,
    costCredits: args.costFor(tryOnType),
    providerId: categoryConfig.providerId,
    fallbackProviderId: categoryConfig.fallbackProviderId,
    categoryConfig,
    vendorId: product.vendorId,
    assets,
    entitlement,
  };
}
