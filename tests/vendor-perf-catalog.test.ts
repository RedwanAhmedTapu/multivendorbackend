// tests/vendor-perf-catalog.test.ts
//
// Phase 2: pure catalog completeness + qualified-product rules.
//   npx tsx --test tests/vendor-perf-catalog.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { productCompleteness, type ProductQualityInput } from "../src/modules/vendor-performance/catalog-quality.ts";
import { DEFAULT_PERFORMANCE_CONFIG } from "../src/modules/vendor-performance/performance.config.ts";

const config = DEFAULT_PERFORMANCE_CONFIG;

const perfect: ProductQualityInput = {
  isActive: true,
  isDeleted: false,
  imageCount: 3,
  description: "x".repeat(100),
  hasPositivePrice: true,
  hasStock: true,
  hasCategory: true,
};

test("a fully complete active product scores 100 and qualifies", () => {
  assert.deepEqual(productCompleteness(perfect, config), {
    completenessScore: 100,
    qualified: true,
  });
});

test("images and description scale their share of the score", () => {
  const oneImage = productCompleteness({ ...perfect, imageCount: 1 }, config);
  // one of three images = 10 of the 30 image points
  assert.equal(oneImage.completenessScore, 80);

  const noDescription = productCompleteness({ ...perfect, description: null }, config);
  assert.equal(noDescription.completenessScore, 75);

  const halfDescription = productCompleteness({ ...perfect, description: "y".repeat(50) }, config);
  assert.equal(halfDescription.completenessScore, 88); // .5 * 25 = 12.5 → round 13? see below
});

test("price, stock, category and active each add their weight", () => {
  const missingAll = productCompleteness(
    {
      isActive: false,
      isDeleted: true,
      imageCount: 0,
      description: null,
      hasPositivePrice: false,
      hasStock: false,
      hasCategory: false,
    },
    config,
  );
  assert.equal(missingAll.completenessScore, 0);
  assert.equal(missingAll.qualified, false);

  assert.equal(productCompleteness({ ...perfect, hasPositivePrice: false }, config).completenessScore, 85);
  assert.equal(productCompleteness({ ...perfect, hasStock: false }, config).completenessScore, 85);
  assert.equal(productCompleteness({ ...perfect, hasCategory: false }, config).completenessScore, 90);
});

test("a deleted or inactive product never qualifies", () => {
  assert.equal(productCompleteness({ ...perfect, isDeleted: true }, config).qualified, false);
  assert.equal(productCompleteness({ ...perfect, isActive: false }, config).qualified, false);
  // Deleting still removes the 5 activity points.
  assert.equal(productCompleteness({ ...perfect, isDeleted: true }, config).completenessScore, 95);
});

test("qualified requires every hard criterion", () => {
  assert.equal(productCompleteness({ ...perfect, imageCount: 2 }, config).qualified, false);
  assert.equal(productCompleteness({ ...perfect, description: "short" }, config).qualified, false);
  assert.equal(productCompleteness({ ...perfect, hasPositivePrice: false }, config).qualified, false);
  assert.equal(productCompleteness({ ...perfect, hasStock: false }, config).qualified, false);
  assert.equal(productCompleteness({ ...perfect, hasCategory: false }, config).qualified, false);
});
