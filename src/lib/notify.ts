// src/lib/notify.ts
//
// Single entry point for creating Notification rows AND pushing them over
// Socket.IO. Before this module every service hand-rolled
// prisma.notification.create with inconsistent audiences, and nothing reached
// a connected client in real time.
//
// Audience model (mirrors controllers/notification.controller.ts):
//   USER     -> targetId is the User.id (rawId) — ADMIN users and CUSTOMERs
//   VENDOR   -> targetId is the Vendor.id — the store owner inbox
//   EMPLOYEE -> targetId is the Employee.id — staff inbox (vendor or admin side)
//
// Socket rooms: on connection every authenticated socket joins
//   notify:USER:{rawId} / notify:VENDOR:{vendorId} / notify:EMPLOYEE:{employeeId}
// (see modules/chat/socket/chat.handler.ts). The REST inbox stays the source
// of truth — the socket event only carries the persisted row's public fields.

import { prisma } from "../config/prisma.ts";
import { SocketEmitter } from "../modules/chat/socket/chat.handler.ts";
import type { Notification, NotificationTargetType, NotificationType, Prisma } from "@prisma/client";

export type NotifyAudience = { targetType: NotificationTargetType; targetId: string };

export interface NotificationInput {
  type: NotificationType;
  title: string;
  message: string;
  actionUrl?: string;
  meta?: Prisma.InputJsonValue;
  orderId?: string;
  productId?: string;
  courierOrderId?: string;
  /** Stored inside meta.dedupeKey; skips creation when an identical-key
   *  notification for the same audience exists within the window.
   *  Pass dedupeWindowMs: null to suppress duplicates forever. */
  dedupeKey?: string;
  dedupeWindowMs?: number | null;
}

/** Post-commit emit collected inside a transaction, flushed by the caller. */
export interface DeferredNotification {
  audience: NotifyAudience;
  notification: Notification;
}

export type NotifyOptions = {
  /** Create inside an interactive transaction; the row is NOT emitted until
   *  the caller flushes `defer` after the transaction resolves. */
  tx?: Prisma.TransactionClient;
  defer?: DeferredNotification[];
};

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export function notificationRoom(audience: NotifyAudience): string {
  return `notify:${audience.targetType}:${audience.targetId}`;
}

/** Push a persisted notification to its audience room. Public fields only. */
export function emitPersistedNotification(audience: NotifyAudience, n: Notification) {
  SocketEmitter.toRoom(notificationRoom(audience)).emit("notification:new", {
    id: n.id,
    type: n.type,
    title: n.title,
    message: n.message,
    actionUrl: n.actionUrl,
    isRead: n.isRead,
    createdAt: n.createdAt,
    targetType: audience.targetType,
    targetId: audience.targetId,
  });
}

/** Flush notifications collected with { tx, defer } once the tx has committed. */
export function flushDeferredNotifications(deferred: DeferredNotification[] | undefined) {
  if (!deferred?.length) return;
  for (const d of deferred) emitPersistedNotification(d.audience, d.notification);
}

/**
 * Drop-in replacement for `client.notification.create({ data })` — creates the
 * row and pushes `notification:new` to the audience room. Works with the
 * global client AND interactive-transaction clients. NOTE: with a tx client
 * the emit fires before commit; callers that need strict post-commit semantics
 * should use createNotification({ tx, defer }) + flushDeferredNotifications.
 */
export async function recordNotification(
  client: { notification: { create: (args: Prisma.NotificationCreateArgs) => Promise<Notification> } },
  args: Prisma.NotificationCreateArgs,
): Promise<Notification> {
  const n = await client.notification.create(args);
  const data = args.data as { targetType?: NotificationTargetType; targetId?: string };
  if (data?.targetType && data?.targetId) {
    emitPersistedNotification({ targetType: data.targetType, targetId: data.targetId }, n);
  }
  return n;
}

/** Emit a `notification:new` payload for rows created via createMany (no ids returned). */
export function emitNotificationFields(
  audience: NotifyAudience,
  fields: { type: string; title: string; message: string; actionUrl?: string | null; createdAt?: Date | string },
) {
  SocketEmitter.toRoom(notificationRoom(audience)).emit("notification:new", {
    id: null,
    type: fields.type,
    title: fields.title,
    message: fields.message,
    actionUrl: fields.actionUrl ?? null,
    isRead: false,
    createdAt: fields.createdAt ?? new Date().toISOString(),
    targetType: audience.targetType,
    targetId: audience.targetId,
  });
}

export async function createNotification(
  audience: NotifyAudience,
  input: NotificationInput,
  opts: NotifyOptions = {},
): Promise<Notification | null> {
  const client = opts.tx ?? prisma;
  const meta =
    input.dedupeKey != null
      ? ({ ...((input.meta as Record<string, unknown> | null) ?? {}), dedupeKey: input.dedupeKey } as Prisma.InputJsonValue)
      : input.meta;

  if (input.dedupeKey != null) {
    const windowMs = input.dedupeWindowMs === undefined ? DEDUPE_WINDOW_MS : input.dedupeWindowMs;
    const existing = await client.notification.findFirst({
      where: {
        ...audience,
        type: input.type,
        ...(windowMs === null ? {} : { createdAt: { gte: new Date(Date.now() - windowMs) } }),
        meta: { path: ["dedupeKey"], equals: input.dedupeKey },
      },
      select: { id: true },
    });
    if (existing) return null;
  }

  const notification = await client.notification.create({
    data: {
      type: input.type,
      title: input.title,
      message: input.message,
      targetType: audience.targetType,
      targetId: audience.targetId,
      actionUrl: input.actionUrl,
      meta,
      orderId: input.orderId,
      productId: input.productId,
      courierOrderId: input.courierOrderId,
    },
  });

  if (opts.defer) opts.defer.push({ audience, notification });
  else emitPersistedNotification(audience, notification);
  return notification;
}

// ---------------------------------------------------------------------------
// Audience helpers
// ---------------------------------------------------------------------------

/** USER audience — targetId is the User.id (rawId). */
export function notifyUser(rawUserId: string, input: NotificationInput, opts?: NotifyOptions) {
  return createNotification({ targetType: "USER", targetId: rawUserId }, input, opts);
}

/** EMPLOYEE audience — targetId is the Employee.id. */
export function notifyEmployee(employeeId: string, input: NotificationInput, opts?: NotifyOptions) {
  return createNotification({ targetType: "EMPLOYEE", targetId: employeeId }, input, opts);
}

/** VENDOR audience — targetId is the Vendor.id (store owner inbox). */
export function notifyVendor(vendorId: string, input: NotificationInput, opts?: NotifyOptions) {
  return createNotification({ targetType: "VENDOR", targetId: vendorId }, input, opts);
}

/**
 * Vendor owner + optionally vendor staff holding `staffPermission`
 * (a key of Employee.permissions JSON, e.g. "orderManagement"). Employees
 * without the permission get nothing — authorization is enforced here,
 * server-side, never by the client.
 */
export async function notifyVendorAudience(
  vendorId: string,
  input: NotificationInput,
  staffPermission?: keyof import("../types/employee.types.ts").CreateEmployeeRequest["permissions"],
  opts?: NotifyOptions,
) {
  const client = opts?.tx ?? prisma;
  const staff = staffPermission
    ? await client.employee.findMany({
        where: { vendorId, isActive: true },
        select: { id: true, permissions: true },
      })
    : [];
  const permitted = staff.filter(
    (e) => (e.permissions as Record<string, unknown> | null)?.[staffPermission as string] === true,
  );

  const created = await createNotification({ targetType: "VENDOR", targetId: vendorId }, input, opts);
  await Promise.all(
    permitted.map((e) => createNotification({ targetType: "EMPLOYEE", targetId: e.id }, input, opts)),
  );
  return created;
}

/**
 * Admin-side recipients: every active ADMIN user (USER audience) plus, when
 * `staffPermission` is given, active admin-side employees (vendorId: null)
 * holding that permission. Pass no permission for owner-level alerts that
 * employees should not see.
 */
export async function notifyAdmins(
  input: NotificationInput,
  staffPermission?: keyof import("../types/employee.types.ts").CreateEmployeeRequest["permissions"],
  opts?: NotifyOptions,
) {
  const client = opts?.tx ?? prisma;
  const [admins, staff] = await Promise.all([
    client.user.findMany({ where: { role: "ADMIN", isActive: true }, select: { id: true } }),
    staffPermission
      ? client.employee.findMany({
          where: { vendorId: null, isActive: true },
          select: { id: true, permissions: true },
        })
      : Promise.resolve([]),
  ]);
  const permittedStaff = staff.filter(
    (e) => (e.permissions as Record<string, unknown> | null)?.[staffPermission as string] === true,
  );

  const results = await Promise.all([
    ...admins.map((a) => createNotification({ targetType: "USER", targetId: a.id }, input, opts)),
    ...permittedStaff.map((e) => createNotification({ targetType: "EMPLOYEE", targetId: e.id }, input, opts)),
  ]);
  return results.filter(Boolean);
}
