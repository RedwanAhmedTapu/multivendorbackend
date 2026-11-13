// routes/notification.routes.ts
//
// Session-scoped inbox for the Notification table. The audience (USER /
// VENDOR / EMPLOYEE) is derived from the token, so one vendor can never read
// or mark another vendor's alerts.
import { Router } from "express";
import { authenticateUser } from "../middlewares/auth.middleware.ts";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "../controllers/notification.controller.ts";

const router = Router();

router.use(authenticateUser);
router.get("/", listNotifications);
router.patch("/read-all", markAllNotificationsRead);
router.patch("/:id/read", markNotificationRead);

export default router;
