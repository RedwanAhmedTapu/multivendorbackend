// src/modules/vendor-performance/catalog-insights.ts
//
// Phase 4: turn the same completeness rule the score uses into per-product
// "what is missing" rows for the admin catalog tab. Pure — the service only
// loads products.

import { productCompleteness, type ProductQualityInput } from "./catalog-quality.ts";
import type { VendorPerformanceConfig } from "./performance.config.ts";

export type CatalogIssueCode =
  | "IMAGES"
  | "DESCRIPTION"
  | "PRICE"
  | "STOCK"
  | "CATEGORY"
  | "INACTIVE";

export interface CatalogIssue {
  code: CatalogIssueCode;
  /** Observed value (images, characters). 0/1 for boolean issues. */
  actual: number;
  /** Value the rule requires. */
  target: number;
}

export interface CatalogProductInput extends ProductQualityInput {
  id: string;
  name: string;
}

export interface CatalogProductView {
  id: string;
  name: string;
  completenessScore: number;
  qualified: boolean;
  issues: CatalogIssue[];
}

export interface CatalogSummary {
  total: number;
  qualified: number;
  averageCompletenessPct: number | null;
  minImages: number;
  minDescriptionChars: number;
}

type CatalogConfig = Pick<
  VendorPerformanceConfig,
  "productMinImages" | "productMinDescriptionChars"
>;

export function catalogIssues(
  input: ProductQualityInput,
  config: CatalogConfig,
): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const descriptionLength = (input.description ?? "").trim().length;

  if (input.imageCount < config.productMinImages) {
    issues.push({ code: "IMAGES", actual: input.imageCount, target: config.productMinImages });
  }
  if (descriptionLength < config.productMinDescriptionChars) {
    issues.push({
      code: "DESCRIPTION",
      actual: descriptionLength,
      target: config.productMinDescriptionChars,
    });
  }
  if (!input.hasPositivePrice) issues.push({ code: "PRICE", actual: 0, target: 1 });
  if (!input.hasStock) issues.push({ code: "STOCK", actual: 0, target: 1 });
  if (!input.hasCategory) issues.push({ code: "CATEGORY", actual: 0, target: 1 });
  if (!input.isActive || input.isDeleted) issues.push({ code: "INACTIVE", actual: 0, target: 1 });

  return issues;
}

export function buildCatalogView(
  products: readonly CatalogProductInput[],
  config: CatalogConfig,
  limit = 50,
): { summary: CatalogSummary; items: CatalogProductView[] } {
  const views: CatalogProductView[] = products.map((product) => {
    const { completenessScore, qualified } = productCompleteness(product, config);
    return {
      id: product.id,
      name: product.name,
      completenessScore,
      qualified,
      issues: catalogIssues(product, config),
    };
  });

  // Weakest first: the admin wants to fix the bottom of the catalog.
  views.sort(
    (a, b) => a.completenessScore - b.completenessScore || a.name.localeCompare(b.name),
  );

  const average =
    views.length > 0
      ? Math.round((views.reduce((sum, view) => sum + view.completenessScore, 0) / views.length) * 10) / 10
      : null;

  return {
    summary: {
      total: views.length,
      qualified: views.filter((view) => view.qualified).length,
      averageCompletenessPct: average,
      minImages: config.productMinImages,
      minDescriptionChars: config.productMinDescriptionChars,
    },
    items: views.slice(0, Math.max(0, limit)),
  };
}
