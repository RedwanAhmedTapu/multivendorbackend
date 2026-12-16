// controllers/notification.controller.ts
//
// The Notification table was write-only: every order/courier/payout alert was
// created with isRead=false and nothing could list or read it, so readAt was
// never populated. These endpoints are the session's own inbox — the audience
// is derived from the authenticated role, never from a request parameter.
import type { Response } from "express";
import { PrismaClient, type NotificationTargetType } from "@prisma/client";
import type { AuthRequest, AuthUser } from "../middlewares/auth.middleware.ts";

const prisma = new PrismaClient();

type Audience = { targetType: NotificationTargetType; targetId: string };

/** Who notifications are addressed to for this session (null = no inbox). */
export function notificationAudience(user: AuthUser | undefined): Audience | null {
  if (!user) return null;
  switch (user.role?.toUpperCase()) {
    case "VENDOR":
      return user.vendorId ? { targetType: "VENDOR", targetId: user.vendorId } : null;
    case "EMPLOYEE":
      return user.employeeId ? { targetType: "EMPLOYEE", targetId: user.employeeId } : null;
    // ADMIN / CUSTOMER (and any other user-table role) are addressed by User.id.
    default:
      return { targetType: "USER", targetId: user.rawId };
  }
}

export async function listNotifications(req: AuthRequest, res: Response) {
  const audience = notificationAudience(req.user);
  if (!audience) return res.status(403).json({ success: false, message: "No notification inbox for this account" });

  const take = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const unreadOnly = req.query.unreadOnly === "true";
  const readOnly = req.query.readOnly === "true";
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;

  const [items, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where: {
        ...audience,
        ...(unreadOnly ? { isRead: false } : {}),
        ...(readOnly ? { isRead: true } : {}),
      },
      orderBy: { createdAt: "desc" },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
    prisma.notification.count({ where: { ...audience, isRead: false } }),
  ]);

  return res.json({
    success: true,
    data: {
      items,
      unreadCount,
      nextCursor: items.length === take ? items[items.length - 1].id : null,
    },
  });
}

export async function markNotificationRead(req: AuthRequest, res: Response) {
  const audience = notificationAudience(req.user);
  if (!audience) return res.status(403).json({ success: false, message: "No notification inbox for this account" });

  const { id } = req.params;
  // Only an UNREAD notification is touched, so readAt keeps the first read time.
  const result = await prisma.notification.updateMany({
    where: { id, ...audience, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });
  if (result.count === 0) {
    const exists = await prisma.notification.count({ where: { id, ...audience } });
    if (!exists) return res.status(404).json({ success: false, message: "Notification not found" });
  }
  return res.json({ success: true, data: { updated: result.count } });
}

export async function markAllNotificationsRead(req: AuthRequest, res: Response) {
  const audience = notificationAudience(req.user);
  if (!audience) return res.status(403).json({ success: false, message: "No notification inbox for this account" });

  const result = await prisma.notification.updateMany({
    where: { ...audience, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });
  return res.json({ success: true, data: { updated: result.count } });
}
