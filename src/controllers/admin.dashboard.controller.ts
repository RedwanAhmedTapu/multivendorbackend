// controllers/admin.dashboard.controller.ts
import type { Request, Response } from "express";
import { getDashboardSummary, resolveRange } from "../services/admin.dashboard.service.ts";

/**
 * Aggregated admin dashboard summary.
 * GET /api/admin/dashboard/summary?preset=30d  (or ?from=ISO&to=ISO)
 */
export const getSummary = async (req: Request, res: Response) => {
  try {
    const range = resolveRange({
      preset: typeof req.query.preset === "string" ? req.query.preset : undefined,
      from: typeof req.query.from === "string" ? req.query.from : undefined,
      to: typeof req.query.to === "string" ? req.query.to : undefined,
    });
    const data = await getDashboardSummary(range);
    return res.json({ success: true, data });
  } catch (err: any) {
    if (err?.message === "Invalid date range") {
      return res.status(400).json({ success: false, message: "Invalid date range" });
    }
    console.error("AdminDashboardController.getSummary error:", err?.message ?? err);
    return res.status(500).json({ success: false, message: "Failed to load dashboard summary" });
  }
};
