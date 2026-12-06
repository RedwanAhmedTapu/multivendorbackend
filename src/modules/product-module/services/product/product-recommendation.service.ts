// services/product/product-recommendation.service.ts
//
// Admin-controlled product recommendation orchestration. Configuration is
// persisted in the shared platform_settings key/value store (same pattern as
// commission / payouts / subscriptions) under RECOMMENDATION_SETTING_KEY as a
// single JSON document with one block per storefront page.
//
// Resolution reuses ProductFilterService directly — the same service functions
// behind the public /featured, /trending, /:id/related, … endpoints — so there
// is exactly one implementation of each source's eligibility rules. Sources
// are processed in the admin-defined priority order; duplicates and excluded
// products (cart contents, the product being viewed) are filtered while
// merging, and lower-priority sources only fill whatever is still missing.

import { prisma } from "../../../../config/prisma.ts";
import { ProductFilterService } from "./product-filter.service.ts";

export const RECOMMENDATION_SETTING_KEY = "product_recommendations";

export const RECOMMENDATION_PAGES = ["product", "cart", "checkout"] as const;
export type RecommendationPage = (typeof RECOMMENDATION_PAGES)[number];

export const RECOMMENDATION_SOURCES = [
  "related",
  "similar",
  "featured",
  "newArrivals",
  "trending",
  "bestSelling",
  "flashSale",
  "discounted",
  "recentlyViewed",
] as const;
export type RecommendationSource = (typeof RECOMMENDATION_SOURCES)[number];

export interface RecommendationSourceConfig {
  key: RecommendationSource;
  enabled: boolean;
}

export interface RecommendationPageConfig {
  enabled: boolean;
  heading: string | null;
  maxItems: number;
  /** Ordered by priority — array position IS the priority. */
  sources: RecommendationSourceConfig[];
}

export interface RecommendationSettings {
  product: RecommendationPageConfig;
  cart: RecommendationPageConfig;
  checkout: RecommendationPageConfig;
}

export interface RecommendationContext {
  /** Single-product context (product details page). Required by related/similar. */
  productId?: string | null;
  /** Products to hide — cart contents on the cart page, the viewed product on PDP. */
  excludeIds?: string[];
  /** Logged-in viewer — required by recentlyViewed. */
  userId?: string | null;
}

export interface RecommendationResult {
  enabled: boolean;
  heading: string | null;
  items: any[];
}

const MIN_ITEMS = 1;
const MAX_ITEMS = 48;
const DEFAULT_HEADING = "You may also like";
const DEFAULT_MAX_ITEMS = 10;

// Sources that only make sense with a single product in context.
const PRODUCT_ONLY_SOURCES: ReadonlySet<RecommendationSource> = new Set(["related", "similar"]);
// Sources backed by per-user data — meaningless (and the endpoint requires
// auth) for anonymous shoppers; cart and checkout both require sign-in.
const AUTH_ONLY_SOURCES: ReadonlySet<RecommendationSource> = new Set(["recentlyViewed"]);
// Cart-like pages have many products in context — related/similar need one.
const CART_LIKE_PAGES: ReadonlySet<RecommendationPage> = new Set(["cart", "checkout"]);

/** Which sources the admin UI may offer for a given page. */
export function sourcesForPage(page: RecommendationPage): RecommendationSource[] {
  return RECOMMENDATION_SOURCES.filter((key) => {
    if (PRODUCT_ONLY_SOURCES.has(key)) return page === "product";
    if (AUTH_ONLY_SOURCES.has(key)) return CART_LIKE_PAGES.has(page);
    return true;
  });
}

function defaultPageConfig(page: RecommendationPage): RecommendationPageConfig {
  // Preserve today's storefront behaviour out of the box: the product page
  // already shows related products; the cart page ships disabled until an
  // admin turns it on.
  const sources = sourcesForPage(page).map((key) => ({
    key,
    enabled: page === "product" ? key === "related" || key === "similar" : false,
  }));
  return { enabled: page === "product", heading: DEFAULT_HEADING, maxItems: DEFAULT_MAX_ITEMS, sources };
}

function sanitizePageConfig(input: unknown, page: RecommendationPage): RecommendationPageConfig {
  const fallback = defaultPageConfig(page);
  if (!input || typeof input !== "object") return fallback;
  const raw = input as Record<string, unknown>;

  const allowed = new Set(sourcesForPage(page));
  const seen = new Set<string>();
  const sources: RecommendationSourceConfig[] = [];
  if (Array.isArray(raw.sources)) {
    for (const entry of raw.sources) {
      if (!entry || typeof entry !== "object") continue;
      const key = (entry as Record<string, unknown>).key;
      if (typeof key !== "string" || !allowed.has(key as RecommendationSource) || seen.has(key)) continue;
      seen.add(key);
      sources.push({ key: key as RecommendationSource, enabled: (entry as any).enabled === true });
    }
  }
  // Sources missing from the payload keep their default position/disabled
  // state appended at the end so a partial update never loses a source.
  for (const def of fallback.sources) {
    if (!seen.has(def.key)) sources.push({ key: def.key, enabled: def.enabled && raw.sources === undefined });
  }

  const maxItems =
    typeof raw.maxItems === "number" && Number.isInteger(raw.maxItems)
      ? Math.min(MAX_ITEMS, Math.max(MIN_ITEMS, raw.maxItems))
      : fallback.maxItems;
  const heading =
    typeof raw.heading === "string" && raw.heading.trim()
      ? raw.heading.trim().slice(0, 120)
      : null;

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
    heading,
    maxItems,
    sources,
  };
}

export function parseRecommendationSettings(raw: string | null | undefined): RecommendationSettings {
  if (!raw) return { product: defaultPageConfig("product"), cart: defaultPageConfig("cart"), checkout: defaultPageConfig("checkout") };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") throw new Error("bad shape");
    const pages = (parsed as Record<string, unknown>).pages ?? parsed;
    return {
      product: sanitizePageConfig((pages as any).product, "product"),
      cart: sanitizePageConfig((pages as any).cart, "cart"),
      checkout: sanitizePageConfig((pages as any).checkout, "checkout"),
    };
  } catch {
    return { product: defaultPageConfig("product"), cart: defaultPageConfig("cart"), checkout: defaultPageConfig("checkout") };
  }
}

export async function getRecommendationSettings(): Promise<RecommendationSettings> {
  const row = await prisma.platformSettings.findUnique({ where: { key: RECOMMENDATION_SETTING_KEY } });
  return parseRecommendationSettings(row?.value);
}

export async function updateRecommendationSettings(input: unknown): Promise<RecommendationSettings> {
  // Merge over the stored config so a partial update (one page only) never
  // resets the other page to defaults.
  const existing = await getRecommendationSettings();
  const pages = (input && typeof input === "object" ? (input as any).pages : input) ?? {};
  const settings: RecommendationSettings = {
    product: pages.product !== undefined ? sanitizePageConfig(pages.product, "product") : existing.product,
    cart: pages.cart !== undefined ? sanitizePageConfig(pages.cart, "cart") : existing.cart,
    checkout: pages.checkout !== undefined ? sanitizePageConfig(pages.checkout, "checkout") : existing.checkout,
  };
  const value = JSON.stringify({ pages: settings });
  await prisma.platformSettings.upsert({
    where: { key: RECOMMENDATION_SETTING_KEY },
    update: { value, note: "Product recommendation source/priority configuration" },
    create: { key: RECOMMENDATION_SETTING_KEY, value, note: "Product recommendation source/priority configuration" },
  });
  return settings;
}

// ── resolution ──────────────────────────────────────────────────────────────

async function fetchSource(source: RecommendationSource, ctx: RecommendationContext, limit: number): Promise<any[]> {
  switch (source) {
    case "related":
      return ctx.productId ? ProductFilterService.related(ctx.productId, limit) : [];
    case "similar":
      return ctx.productId ? ProductFilterService.similar(ctx.productId, limit) : [];
    case "featured":
      return ProductFilterService.featured(limit);
    case "newArrivals":
      return ProductFilterService.newArrivals(limit);
    case "trending":
      return ProductFilterService.trending(limit);
    case "bestSelling":
      return ProductFilterService.bestSelling(limit);
    case "flashSale":
      return ProductFilterService.flashSale(limit);
    case "discounted":
      return ProductFilterService.discounted(limit);
    case "recentlyViewed":
      return ctx.userId ? ProductFilterService.recentlyViewed(ctx.userId, limit) : [];
    default:
      return [];
  }
}

/**
 * Resolve the product list for one page. Sources run in configured priority
 * order; each contributes only products not already collected or excluded,
 * until maxItems is reached. A failing source is skipped rather than failing
 * the whole section.
 */
export async function resolveRecommendations(
  page: RecommendationPage,
  ctx: RecommendationContext,
): Promise<RecommendationResult> {
  const settings = await getRecommendationSettings();
  const config = settings[page];
  if (!config.enabled) return { enabled: false, heading: null, items: [] };

  const exclude = new Set<string>([
    ...(ctx.excludeIds ?? []),
    ...(ctx.productId ? [ctx.productId] : []),
  ]);
  const seen = new Set<string>(exclude);
  const items: any[] = [];

  for (const source of config.sources) {
    if (items.length >= config.maxItems) break;
    if (!source.enabled) continue;
    // Sources inapplicable to this context are skipped, not errored — e.g. a
    // stale config enabling related/similar on the cart page.
    if (PRODUCT_ONLY_SOURCES.has(source.key) && !ctx.productId) continue;
    if (AUTH_ONLY_SOURCES.has(source.key) && !ctx.userId) continue;

    let batch: any[] = [];
    try {
      batch = await fetchSource(source.key, ctx, config.maxItems);
    } catch {
      continue; // one bad source must not blank the whole section
    }
    for (const product of Array.isArray(batch) ? batch : []) {
      if (!product?.id || seen.has(product.id)) continue;
      seen.add(product.id);
      items.push(product);
      if (items.length >= config.maxItems) break;
    }
  }

  return { enabled: true, heading: config.heading ?? DEFAULT_HEADING, items };
}
