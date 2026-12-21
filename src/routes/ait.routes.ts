import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../middlewares/auth.middleware.ts";
import { blockVendorEmployees } from "../middlewares/permission.middleware.ts";
import { prisma } from "../config/prisma.ts";

const router = Router();
router.use(authenticateUser, authorizeRoles("ADMIN"), blockVendorEmployees);

const AIT_ENABLED_KEY = "ait_enabled";
const AIT_RATE_KEY = "ait_rate";

/** GET /api/admin/ait — read current AIT settings */
router.get("/", async (req: any, res: any) => {
  try {
    const [enabledRow, rateRow] = await Promise.all([
      prisma.platformSettings.findUnique({ where: { key: AIT_ENABLED_KEY } }),
      prisma.platformSettings.findUnique({ where: { key: AIT_RATE_KEY } }),
    ]);
    return res.json({
      success: true,
      data: {
        enabled: enabledRow?.value === "true",
        rate: rateRow ? Number(rateRow.value) : 0,
        updatedAt: rateRow?.updatedAt ?? enabledRow?.updatedAt ?? null,
      },
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

/** PUT /api/admin/ait — update AIT settings */
router.put("/", async (req: any, res: any) => {
  try {
    const { enabled, rate } = req.body;
    if (typeof enabled !== "boolean") return res.status(400).json({ success: false, message: "enabled must be boolean" });
    if (typeof rate !== "number" || rate < 0 || rate > 100) return res.status(400).json({ success: false, message: "rate must be a number between 0 and 100" });

    const actorId = req.user?.id ?? "unknown";
    await Promise.all([
      prisma.platformSettings.upsert({
        where: { key: AIT_ENABLED_KEY },
        create: { key: AIT_ENABLED_KEY, value: String(enabled), note: `Set by admin ${actorId}` },
        update: { value: String(enabled), note: `Updated by admin ${actorId}` },
      }),
      prisma.platformSettings.upsert({
        where: { key: AIT_RATE_KEY },
        create: { key: AIT_RATE_KEY, value: String(rate), note: `Set by admin ${actorId}` },
        update: { value: String(rate), note: `Updated by admin ${actorId}` },
      }),
    ]);

    // Audit log
    await prisma.auditLog.create({
      data: {
        action: "AIT_SETTINGS_UPDATED",
        entity: "PlatformSettings",
        entityId: AIT_RATE_KEY,
        newData: { enabled, rate },
        userId: actorId,
      },
    });

    return res.json({ success: true, data: { enabled, rate } });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

export default router;
