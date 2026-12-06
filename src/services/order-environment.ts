// src/services/order-environment.ts
//
// The environment an order was quoted/placed under, and the environment its
// booking intent was created under. Stored in additive columns that may not
// exist yet:
//
//   ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "environment" VARCHAR(16);
//   ALTER TABLE "courier_orders" ADD COLUMN IF NOT EXISTS "environment" VARCHAR(16);
//
// Until that SQL is applied this module is a safe no-op: column presence is
// probed once (cached) and every read returns null / every write does nothing.
// Nothing here is typed through the Prisma client, so the running build works
// before and after the migration.

import { prismaDirect } from "../config/prisma.ts";
import { isTestHarness } from "../modules/courier/rate-limit/rate-limit.service.ts";
import {
  normalizeActiveEnvironment,
  type ActiveEnvironment,
} from "../modules/courier/active-environment.ts";

type EnvironmentTable = "orders" | "courier_orders";

const COLUMN_CHECK_TTL_MS = 60_000;
const presence = new Map<EnvironmentTable, { present: boolean; checkedAt: number }>();

/** Tests force the additive column on/off; production relies on the probe. */
let presenceOverride: boolean | null = null;

type EnvironmentReadOverride = (
  table: EnvironmentTable,
  id: string,
) => ActiveEnvironment | null | Promise<ActiveEnvironment | null>;

let readOverride: EnvironmentReadOverride | null = null;

export function setOrderEnvironmentColumnForTests(present: boolean | null): void {
  presenceOverride = present;
  presence.clear();
}

export function setOrderEnvironmentReaderForTests(reader: EnvironmentReadOverride | null): void {
  readOverride = reader;
  presence.clear();
}

async function hasEnvironmentColumn(table: EnvironmentTable): Promise<boolean> {
  if (presenceOverride !== null) return presenceOverride;
  // DB-free test harness: report absent so no raw SQL is attempted.
  if (isTestHarness()) return false;
  const cached = presence.get(table);
  if (cached && Date.now() - cached.checkedAt < COLUMN_CHECK_TTL_MS) return cached.present;
  try {
    const rows = await prismaDirect.$queryRawUnsafe<{ present: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = $1
           AND column_name = 'environment'
       ) AS present`,
      table,
    );
    const present = Boolean(rows?.[0]?.present);
    presence.set(table, { present, checkedAt: Date.now() });
    return present;
  } catch {
    presence.set(table, { present: false, checkedAt: Date.now() });
    return false;
  }
}

/** Test hook: forget the cached column-presence probe. */
export function resetOrderEnvironmentProbeForTests(): void {
  presence.clear();
}

/**
 * Writes the environment on a row. `db` may be the module client or a caller's
 * transaction client so the write commits with the row it describes. Returns
 * false when the column is absent (migration not applied yet).
 */
async function writeEnvironment(
  db: any,
  table: EnvironmentTable,
  id: string,
  environment: ActiveEnvironment,
): Promise<boolean> {
  if (!(await hasEnvironmentColumn(table))) return false;
  const client = db ?? prismaDirect;
  try {
    await client.$executeRawUnsafe(
      `UPDATE "${table}" SET "environment" = $1 WHERE "id" = $2`,
      environment,
      id,
    );
    return true;
  } catch {
    return false;
  }
}

async function readEnvironment(table: EnvironmentTable, id: string): Promise<ActiveEnvironment | null> {
  if (readOverride) return readOverride(table, id);
  if (!(await hasEnvironmentColumn(table))) return null;
  try {
    const rows = await prismaDirect.$queryRawUnsafe<{ environment: string | null }[]>(
      `SELECT "environment" FROM "${table}" WHERE "id" = $1 LIMIT 1`,
      id,
    );
    return normalizeActiveEnvironment(rows?.[0]?.environment);
  } catch {
    return null;
  }
}

export async function setOrderEnvironment(
  db: any,
  orderId: string,
  environment: ActiveEnvironment,
): Promise<boolean> {
  return writeEnvironment(db, "orders", orderId, environment);
}

export async function getOrderEnvironment(orderId: string): Promise<ActiveEnvironment | null> {
  return readEnvironment("orders", orderId);
}

export async function setCourierOrderEnvironment(
  db: any,
  courierOrderId: string,
  environment: ActiveEnvironment,
): Promise<boolean> {
  return writeEnvironment(db, "courier_orders", courierOrderId, environment);
}

export async function getCourierOrderEnvironment(
  courierOrderId: string,
): Promise<ActiveEnvironment | null> {
  return readEnvironment("courier_orders", courierOrderId);
}
