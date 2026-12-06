// tests/storefront-theme-routes.security.test.ts
//
// Phase 1 (storefront theme) route security through the REAL middleware
// stacks:
//   P (1) public    — GET /storefront (no middleware; published config only)
//   A (7) ADMIN only — draft read/write, discard, reset, publish, restore and
//                      GET /storefront/nav-suggestions
//
// ADMIN-only is deliberate (approval: "draft reads ADMIN-only"): unlike the
// palette routes, an EMPLOYEE with `themeManagement` is DENIED here. That
// expectation is asserted explicitly so a future change is a conscious one.
// DB-free: user/vendor/employee lookups stubbed on the shared Prisma client;
// tokens signed with the test process's ACCESS_TOKEN_SECRET. Run with:
//   ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/storefront-theme-routes.security.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { prisma } from "../src/config/prisma.ts";
import themeRoutes from "../src/routes/theme.routes.ts";
import { authenticateUser } from "../src/middlewares/auth.middleware.ts";

// ── helpers (same conventions as theme-palette-routes.security.test.ts) ────

function fakeRes() {
  const res: any = { statusCode: 200, body: undefined, ended: false };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; res.ended = true; res.onEnd?.(); return res; };
  return res;
}

function run(fn: any, req: any, res: any): Promise<"next" | "ended"> {
  return new Promise((resolve, reject) => {
    res.onEnd = () => resolve("ended");
    try {
      const out = fn(req, res, (err?: unknown) => (err ? reject(err) : resolve("next")));
      if (out && typeof out.then === "function") out.catch(reject);
    } catch (e) {
      reject(e);
    }
  });
}

const routeLayers = () => (themeRoutes as any).stack.filter((l: any) => l.route);
function routeHandles(method: string, path: string) {
  const layer = routeLayers().find((l: any) => l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} not registered`);
  return layer.route.stack.map((s: any) => s.handle);
}

type Group = "A" | "P";
const ROUTES: [string, string, Group][] = [
  ["get", "/storefront", "P"],
  ["get", "/storefront/draft", "A"],
  ["put", "/storefront/draft", "A"],
  ["post", "/storefront/draft/discard", "A"],
  ["post", "/storefront/draft/reset-defaults", "A"],
  ["post", "/storefront/publish", "A"],
  ["post", "/storefront/restore-previous", "A"],
  ["get", "/storefront/nav-suggestions", "A"],
];

// ── identities ──────────────────────────────────────────────────────────────

const PEOPLE = {
  ADMIN: { user: { id: "U_ADMIN", role: "ADMIN", vendorId: null }, employee: { id: "EMP_ADMIN", vendorId: null, permissions: {} } },
  AEMP_GRANTED: { user: { id: "U_AEMP_G", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_AG", vendorId: null, permissions: { themeManagement: true } } },
  AEMP: { user: { id: "U_AEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_A", vendorId: null, permissions: {} } },
  VENDOR: { user: { id: "U_VENDOR", role: "VENDOR", vendorId: "V1" }, employee: null },
  CUSTOMER: { user: { id: "U_CUST", role: "CUSTOMER", vendorId: null }, employee: null },
} as const;
type Who = keyof typeof PEOPLE | "ANONYMOUS";
const WHO: Who[] = ["ADMIN", "AEMP_GRANTED", "AEMP", "VENDOR", "CUSTOMER", "ANONYMOUS"];

function stubAuth() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  const byUserId = new Map(Object.values(PEOPLE).map((p) => [p.user.id, p]));
  const byEmpId = new Map(Object.values(PEOPLE).map((p) => [p.employee?.id, p]));
  set(prisma.user, "findUnique", async ({ where }: any) => {
    const p = byUserId.get(where.id);
    return p ? { id: p.user.id, name: "n", email: null, role: p.user.role, isActive: true, vendorId: p.user.vendorId } : null;
  });
  set(prisma.vendor, "findUnique", async ({ where }: any) => (where.id === "V1" ? { id: "V1", storeName: "Store", email: null } : null));
  set(prisma.employee, "findFirst", async ({ where }: any) => {
    const p = byUserId.get(where.userId);
    return p?.employee ? { id: p.employee.id, vendorId: p.employee.vendorId } : null;
  });
  set(prisma.employee, "findUnique", async ({ where }: any) => {
    const p = byEmpId.get(where.id);
    return p?.employee ? { permissions: p.employee.permissions, isActive: true, vendorId: p.employee.vendorId } : null;
  });
  return () => restores.reverse().forEach((r) => r());
}

function requestFor(who: Who, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (who !== "ANONYMOUS") {
    const p = PEOPLE[who];
    headers.authorization = `Bearer ${jwt.sign({ id: p.user.id, role: p.user.role }, process.env.ACCESS_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "5m" })}`;
  }
  return { method: method.toUpperCase(), path, url: path, headers, body: {}, query: {}, params: {} };
}

async function outcome(who: Who, method: string, path: string) {
  const req = requestFor(who, method, path);
  const res = fakeRes();
  const handles = routeHandles(method, path);
  for (const h of handles.slice(0, -1)) {
    if ((await run(h, req, res)) === "ended") return { out: String(res.statusCode), req, res };
  }
  return { out: "controller", req, res };
}

const EXPECTED: Record<Group, Record<Who, string>> = {
  P: { ADMIN: "controller", AEMP_GRANTED: "controller", AEMP: "controller", VENDOR: "controller", CUSTOMER: "controller", ANONYMOUS: "controller" },
  A: { ADMIN: "controller", AEMP_GRANTED: "403", AEMP: "403", VENDOR: "403", CUSTOMER: "403", ANONYMOUS: "401" },
};

// ── structure ───────────────────────────────────────────────────────────────

test("all eight storefront theme routes are mounted (1 public / 7 ADMIN)", () => {
  for (const [method, path] of ROUTES) routeHandles(method, path);
  const count = (g: Group) => ROUTES.filter((r) => r[2] === g).length;
  assert.deepEqual([count("A"), count("P")], [7, 1]);
});

test("public storefront read has no middleware; ADMIN routes are auth → role → controller", () => {
  for (const [method, path, group] of ROUTES) {
    const handles = routeHandles(method, path);
    if (group === "P") {
      assert.equal(handles.length, 1, `${path}: public route must have no middleware`);
      continue;
    }
    assert.equal(handles[0], authenticateUser, `${path}: authenticateUser must run first`);
    assert.equal(handles.length, 3, `${path}: authenticateUser + authorizeRoles + controller`);
  }
});

// ── access matrix ───────────────────────────────────────────────────────────

test("access matrix: 8 routes × 6 identities", async () => {
  const restore = stubAuth();
  try {
    const mismatches: string[] = [];
    for (const [method, path, group] of ROUTES) {
      for (const who of WHO) {
        const { out } = await outcome(who, method, path);
        const expected = EXPECTED[group][who];
        if (out !== expected) mismatches.push(`${method.toUpperCase()} ${path} as ${who}: expected ${expected}, got ${out}`);
      }
    }
    assert.deepEqual(mismatches, []);
  } finally {
    restore();
  }
});

test("storefront theme drafts are ADMIN-only: an admin-side employee with themeManagement is denied (unlike palettes)", async () => {
  const restore = stubAuth();
  try {
    for (const [method, path] of ROUTES.filter((r) => r[2] === "A")) {
      const { out } = await outcome("AEMP_GRANTED", method, path);
      assert.equal(out, "403", `${method.toUpperCase()} ${path}`);
    }
  } finally {
    restore();
  }
});

test("anonymous visitors can read the published storefront theme and nothing else", async () => {
  const restore = stubAuth();
  try {
    assert.equal((await outcome("ANONYMOUS", "get", "/storefront")).out, "controller");
    for (const [method, path] of ROUTES.filter((r) => r[2] === "A")) {
      assert.equal((await outcome("ANONYMOUS", method, path)).out, "401", `${method.toUpperCase()} ${path}`);
    }
  } finally {
    restore();
  }
});
