// tests/commission-routes.security.test.ts
//
// /api/admin/commission access through the REAL middleware stack.
// Reads: ADMIN + admin-side employees holding orderManagement; vendor
// accounts are blocked. Writes: ADMIN only. DB-free (auth lookups stubbed).
//
//   ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/commission-routes.security.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

process.env.ACCESS_TOKEN_SECRET ??= "test-only-secret";

const { prisma } = await import("../src/config/prisma.ts");
const { default: commissionRoutes } = await import("../src/routes/commission.routes.ts");

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    res.onEnd?.();
    return res;
  };
  return res;
}

function run(fn: any, req: any, res: any): Promise<"next" | "ended"> {
  return new Promise((resolve, reject) => {
    res.onEnd = () => resolve("ended");
    try {
      const out = fn(req, res, (err?: unknown) => (err ? reject(err) : resolve("next")));
      if (out && typeof out.then === "function") out.catch(reject);
    } catch (error) {
      reject(error);
    }
  });
}

const routeLayers = () => (commissionRoutes as any).stack.filter((l: any) => l.route);
function routeHandles(method: string, path: string) {
  const layer = routeLayers().find((l: any) => l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} not registered`);
  return layer.route.stack.map((s: any) => s.handle);
}
/** router.use(...) layers (authenticateUser) are not part of route.stack. */
const routerUseHandles = () =>
  (commissionRoutes as any).stack
    .filter((l: any) => !l.route && l.handle.length < 4)
    .map((l: any) => l.handle);

const ROUTES: [string, string, "R" | "W"][] = [
  ["get", "/overview", "R"],
  ["get", "/settings", "R"],
  ["put", "/settings", "W"],
  ["get", "/categories", "R"],
  ["put", "/categories/:categoryId", "W"],
  ["get", "/vendors", "R"],
  ["get", "/rate-check", "R"],
  ["get", "/vendors/:vendorId/rate-check", "R"],
  ["post", "/vendors/bulk/preview", "W"],
  ["post", "/vendors/bulk", "W"],
  ["get", "/vendors/:vendorId", "R"],
  ["put", "/vendors/:vendorId", "W"],
  ["delete", "/vendors/:vendorId/rate", "W"],
  ["delete", "/vendors/:vendorId/adjustment", "W"],
  ["get", "/history", "R"],
  ["get", "/excel/template", "R"],
  ["post", "/excel/preview", "W"],
  ["post", "/excel/apply", "W"],
  ["get", "/badges", "R"],
  ["get", "/badges/:badgeId/rate-check", "R"],
  ["post", "/badges", "W"],
  ["put", "/badges/:badgeId", "W"],
  ["put", "/badges/:badgeId/rule", "W"],
  ["put", "/badges/:badgeId/overrides", "W"],
  ["delete", "/badges/:badgeId/overrides/:categoryId", "W"],
  ["post", "/badges/:badgeId/assign", "W"],
  ["delete", "/badges/:badgeId/assign/:vendorId", "W"],
  ["put", "/badges/:badgeId/assign/:vendorId", "W"],
  ["get", "/badges/:badgeId/eligibility", "R"],
  ["post", "/badges/:badgeId/recalculate", "W"],
];

const PEOPLE = {
  ADMIN: { user: { id: "U_ADMIN", role: "ADMIN", vendorId: null }, employee: { id: "EMP_ADMIN", vendorId: null }, permissions: {} },
  ADMIN_SIDE_EMPLOYEE: { user: { id: "U_AEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_A", vendorId: null }, permissions: { orderManagement: true } },
  ADMIN_SIDE_NO_PERM: { user: { id: "U_NEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_N", vendorId: null }, permissions: {} },
  VENDOR_EMPLOYEE: { user: { id: "U_VEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_V", vendorId: "V1" }, permissions: { orderManagement: true } },
  VENDOR: { user: { id: "U_VENDOR", role: "VENDOR", vendorId: "V1" }, employee: null, permissions: {} },
  CUSTOMER: { user: { id: "U_CUST", role: "CUSTOMER", vendorId: null }, employee: null, permissions: {} },
} as const;
type Who = keyof typeof PEOPLE | "ANONYMOUS";
const WHO: Who[] = ["ADMIN", "ADMIN_SIDE_EMPLOYEE", "ADMIN_SIDE_NO_PERM", "VENDOR_EMPLOYEE", "VENDOR", "CUSTOMER", "ANONYMOUS"];

function stubAuth() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const original = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = original));
  };
  const byUserId = new Map(Object.values(PEOPLE).map((p) => [p.user.id, p]));
  const byEmployeeId = new Map(
    Object.values(PEOPLE)
      .filter((p) => p.employee)
      .map((p) => [(p.employee as any).id, p]),
  );
  set(prisma.user, "findUnique", async ({ where }: any) => {
    const p = byUserId.get(where.id);
    return p ? { id: p.user.id, name: "n", email: null, role: p.user.role, isActive: true, vendorId: p.user.vendorId } : null;
  });
  set(prisma.vendor, "findUnique", async ({ where }: any) => (where.id === "V1" ? { id: "V1", storeName: "Store", email: null } : null));
  set(prisma.employee, "findFirst", async ({ where }: any) => byUserId.get(where.userId)?.employee ?? null);
  set(prisma.employee, "findUnique", async ({ where }: any) => {
    const p = byEmployeeId.get(where.id);
    return p ? { id: (p.employee as any).id, permissions: p.permissions, isActive: true } : null;
  });
  return () => restores.reverse().forEach((r) => r());
}

function requestFor(who: Who, method: string, path: string) {
  const concrete = path.replace(/:[A-Za-z]+/g, "x");
  const headers: Record<string, string> = {};
  if (who !== "ANONYMOUS") {
    const p = PEOPLE[who];
    headers.authorization = `Bearer ${jwt.sign({ id: p.user.id, role: p.user.role }, process.env.ACCESS_TOKEN_SECRET!, {
      algorithm: "HS256",
      expiresIn: "5m",
    })}`;
  }
  return { method: method.toUpperCase(), path: concrete, url: concrete, headers, body: {}, query: {}, params: {} };
}

async function outcome(who: Who, method: string, path: string) {
  const req = requestFor(who, method, path);
  const res = fakeRes();
  for (const handle of [...routerUseHandles(), ...routeHandles(method, path).slice(0, -1)]) {
    if ((await run(handle, req, res)) === "ended") return String(res.statusCode);
  }
  return "controller";
}

const EXPECTED: Record<"R" | "W", Record<Who, string>> = {
  R: {
    ADMIN: "controller",
    ADMIN_SIDE_EMPLOYEE: "controller",
    ADMIN_SIDE_NO_PERM: "403",
    VENDOR_EMPLOYEE: "403",
    VENDOR: "403",
    CUSTOMER: "403",
    ANONYMOUS: "401",
  },
  W: {
    ADMIN: "controller",
    ADMIN_SIDE_EMPLOYEE: "403",
    ADMIN_SIDE_NO_PERM: "403",
    VENDOR_EMPLOYEE: "403",
    VENDOR: "403",
    CUSTOMER: "403",
    ANONYMOUS: "401",
  },
};

test("all 30 commission routes are mounted", () => {
  const mounted = routeLayers()
    .flatMap((l: any) => Object.keys(l.route.methods).map((m: string) => `${m} ${l.route.path}`))
    .sort();
  assert.deepEqual(mounted, ROUTES.map(([m, p]) => `${m} ${p}`).sort());
});

test("read and write gates match the commission module policy", async () => {
  const restore = stubAuth();
  try {
    for (const [method, path, group] of ROUTES) {
      for (const who of WHO) {
        assert.equal(await outcome(who, method, path), EXPECTED[group][who], `${method.toUpperCase()} ${path} as ${who}`);
      }
    }
  } finally {
    restore();
  }
});
