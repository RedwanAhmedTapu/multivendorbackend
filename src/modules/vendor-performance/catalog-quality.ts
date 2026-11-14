// src/modules/vendor-performance/catalog-quality.ts
//
// Phase 2: pure catalog scoring. The nightly job computes one 0-100
// completeness score per product and decides whether it counts as a
// "qualified" product; the Phase 3 checklist reuses the same verdict.
//
// Weights sum to 100:
//   images 30 · description 25 · price 15 · stock 15 · category 10 · active 5

import type { VendorPerformanceConfig } from "./performance.config.ts";

export interface ProductQualityInput {
  isActive: boolean;
  isDeleted: boolean;
  imageCount: number;
  description: string | null;
  hasPositivePrice: boolean;
  /** At least one variant with stock > 0. */
  hasStock: boolean;
  hasCategory: boolean;
}

export interface ProductQuality {
  completenessScore: number;
  qualified: boolean;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export function productCompleteness(
  input: ProductQualityInput,
  config: Pick<VendorPerformanceConfig, "productMinImages" | "productMinDescriptionChars">,
): ProductQuality {
  const imageRatio = clamp01(input.imageCount / Math.max(1, config.productMinImages));
  const descriptionLength = (input.description ?? "").trim().length;
  const descriptionRatio = clamp01(descriptionLength / Math.max(1, config.productMinDescriptionChars));
  const active = input.isActive && !input.isDeleted;

  const score =
    imageRatio * 30 +
    descriptionRatio * 25 +
    (input.hasPositivePrice ? 15 : 0) +
    (input.hasStock ? 15 : 0) +
    (input.hasCategory ? 10 : 0) +
    (active ? 5 : 0);

  const qualified =
    active &&
    input.imageCount >= config.productMinImages &&
    descriptionLength >= config.productMinDescriptionChars &&
    input.hasPositivePrice &&
    input.hasStock &&
    input.hasCategory;

  return { completenessScore: Math.round(score), qualified };
}
