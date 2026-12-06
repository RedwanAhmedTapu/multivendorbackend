// controllers/product-recommendation.controller.ts
//
// Recommendation configuration + resolution endpoints:
//   GET  /api/products/recommendations              — public, resolved product list
//   GET  /api/products/admin/recommendations-config — admin read
//   PUT  /api/products/admin/recommendations-config — admin write
//
// Resolution delegates to product-recommendation.service.ts, which reuses
// ProductFilterService — the same functions behind the existing public
// discovery endpoints — so eligibility rules are never duplicated.

import type { Request, Response } from "express";
import {
  getRecommendationSettings,
  resolveRecommendations,
  updateRecommendationSettings,
  RECOMMENDATION_PAGES,
  type RecommendationPage,
} from "../services/product/product-recommendation.service.ts";
import { ok, fail, handleError } from "../utils/response.ts";

function parsePage(value: unknown): RecommendationPage | null {
  return typeof value === "string" && (RECOMMENDATION_PAGES as readonly string[]).includes(value)
    ? (value as RecommendationPage)
    : null;
}

export const ProductRecommendationController = {
  // GET /api/products/recommendations?page=product|cart&productId=&exclude=
  // Public: works anonymously; recentlyViewed simply contributes nothing
  // without a session (optionalAuthenticateUser populates req.user when a
  // valid token is present).
  async resolve(req: Request, res: Response) {
    try {
      const page = parsePage(req.query.page);
      if (!page) return fail(res, "Query 'page' must be 'product', 'cart' or 'checkout'", { status: 400 });

      const productId = typeof req.query.productId === "string" && req.query.productId.trim()
        ? req.query.productId.trim()
        : null;
      const excludeIds = typeof req.query.exclude === "string" && req.query.exclude.trim()
        ? req.query.exclude.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100)
        : [];

      const result = await resolveRecommendations(page, {
        productId,
        excludeIds,
        userId: (req as any).user?.id ?? null,
      });
      return ok(res, result, { message: "Recommendations resolved" });
    } catch (error: any) {
      return handleError(res, error, "Failed to resolve recommendations");
    }
  },

  // GET /api/products/admin/recommendations-config
  async getConfig(_req: Request, res: Response) {
    try {
      const settings = await getRecommendationSettings();
      return ok(res, { pages: settings }, { message: "Recommendation settings" });
    } catch (error: any) {
      return handleError(res, error, "Failed to load recommendation settings");
    }
  },

  // PUT /api/products/admin/recommendations-config  body: { pages: { product?, cart? } }
  async updateConfig(req: Request, res: Response) {
    try {
      const settings = await updateRecommendationSettings(req.body);
      return ok(res, { pages: settings }, { message: "Recommendation settings saved" });
    } catch (error: any) {
      return handleError(res, error, "Failed to save recommendation settings");
    }
  },
};
