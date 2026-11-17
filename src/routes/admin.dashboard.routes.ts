// routes/admin.dashboard.routes.ts
//
// Platform-wide dashboard analytics. ADMIN only — deliberately stricter than
// /api/admin-orders (which allows admin-side employees with orderManagement):
// this endpoint aggregates platform financials, so no employee permission
// checkbox unlocks it. Vendor employees never reach it (authenticateUser
// resolves their role as EMPLOYEE; authorizeRoles("ADMIN") rejects).
import { Router } from "express";
import { authenticateUser, authorizeRoles } from "../middlewares/auth.middleware.ts";
import { getSummary } from "../controllers/admin.dashboard.controller.ts";

const router = Router();

router.use(authenticateUser, authorizeRoles("ADMIN"));
router.get("/summary", getSummary);

export default router;
