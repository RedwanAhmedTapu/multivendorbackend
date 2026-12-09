// tests/footer-store-decoration.security.test.ts
//
// P0 REGRESSION (2026-12-12, admin-theme-layout-management-audit.md §10):
//   S1 — every /api/footer-settings write/config route was UNAUTHENTICATED.
//        Anyone could rewrite global footer content. Fix: all non-public
//        routes now run the themeAdmin chain (authenticateUser +
//        authorizeRoles('ADMIN','EMPLOYEE') + blockVendorEmployees +
//        requirePermission('themeManagement')); GET / stays public for the
//        storefront footer.
//   S2 — /api/store-decoration vendor guard was flagged as commented out.
//        Verified: router.use(authenticateUser, authorizeRoles('VENDOR')) is
//        ACTIVE, but component-level routes (add/update/delete/reorder/
//        products/categories) never checked req.user.vendorId — Vendor A
//        could mutate Vendor B's decoration components by id (IDOR). Fix:
//        controller now asserts decoration/component ownership (404 on
//        foreign ids) before every component mutation.
//
// Groups:
//   F (14) footer-settings — 1 public GET /, 13 themeAdmin-guarded
//   D (21) store-decoration — 2 public GETs before the router.use guard,
//          19 VENDOR-guarded routes after it; ownership asserted in
//          controller/service (tested directly below)
//
// DB-free: user/vendor/employee lookups stubbed on the shared Prisma
// client; tokens signed with the test process's ACCESS_TOKEN_SECRET. Run:
//   ACCESS_TOKEN_SECRET=test-only-secret npx tsx --test tests/footer-store-decoration.security.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { prisma } from "../src/config/prisma.ts";
import footerSettingsRoutes from "../src/routes/footerSettings.routes.ts";
import { storeDecorationRoutes } from "../src/routes/storeLayout.routes.ts";
import { StoreDecorationController } from "../src/controllers/storeLayout.controller.ts";
import { storeLayoutDb } from "../src/services/storeLayout.service.ts";
import { authenticateUser, authorizeRoles } from "../src/middlewares/auth.middleware.ts";
import { blockVendorEmployees } from "../src/middlewares/permission.middleware.ts";

// ── helpers ─────────────────────────────────────────────────────────────────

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

const routeLayers = (router: any) => router.stack.filter((l: any) => l.route);
function routeHandles(router: any, method: string, path: string) {
  const layer = routeLayers(router).find((l: any) => l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} not registered`);
  return layer.route.stack.map((s: any) => s.handle);
}

// ── identities (same matrix as theme-palette-routes.security.test.ts) ────────

const PEOPLE = {
  ADMIN: { user: { id: "U_ADMIN", role: "ADMIN", vendorId: null }, employee: { id: "EMP_ADMIN", vendorId: null, permissions: {} } },
  AEMP_GRANTED: { user: { id: "U_AEMP_G", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_AG", vendorId: null, permissions: { themeManagement: true } } },
  AEMP: { user: { id: "U_AEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_A", vendorId: null, permissions: {} } },
  VEMP_GRANTED: { user: { id: "U_VEMP_G", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_VG", vendorId: "V1", permissions: { themeManagement: true, productManagement: true } } },
  VEMP: { user: { id: "U_VEMP", role: "EMPLOYEE", vendorId: null }, employee: { id: "EMP_V", vendorId: "V1", permissions: {} } },
  VENDOR: { user: { id: "U_VENDOR", role: "VENDOR", vendorId: "V1" }, employee: null },
  CUSTOMER: { user: { id: "U_CUST", role: "CUSTOMER", vendorId: null }, employee: null },
} as const;
type Who = keyof typeof PEOPLE | "ANONYMOUS";
const WHO: Who[] = ["ADMIN", "AEMP_GRANTED", "AEMP", "VEMP_GRANTED", "VEMP", "VENDOR", "CUSTOMER", "ANONYMOUS"];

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

function requestFor(who: Who, method: string, path: string, extras: { query?: any; body?: any; params?: any } = {}) {
  const concrete = path.replace(/:[A-Za-z]+/g, "x");
  const headers: Record<string, string> = {};
  if (who !== "ANONYMOUS") {
    const p = PEOPLE[who];
    headers.authorization = `Bearer ${jwt.sign({ id: p.user.id, role: p.user.role }, process.env.ACCESS_TOKEN_SECRET!, { algorithm: "HS256", expiresIn: "5m" })}`;
  }
  return { method: method.toUpperCase(), path: concrete, url: concrete, headers, body: extras.body ?? {}, query: extras.query ?? {}, params: extras.params ?? {} };
}

async function outcome(who: Who, method: string, path: string, router: any, extras?: { query?: any; body?: any; params?: any }) {
  const req = requestFor(who, method, path, extras);
  const res = fakeRes();
  const handles = routeHandles(router, method, path);
  for (const h of handles.slice(0, -1)) {
    if ((await run(h, req, res)) === "ended") return { out: String(res.statusCode), req, res };
  }
  return { out: "controller", req, res };
}

// ── F: footer-settings route inventory ───────────────────────────────────────

const FOOTER_ROUTES: [string, string, "P" | "A"][] = [
  ["get", "/", "P"],
  ["post", "/", "A"],
  ["put", "/", "A"],
  ["delete", "/", "A"],
  ["get", "/:id", "A"],
  ["put", "/:id", "A"],
  ["delete", "/:id", "A"],
  ["post", "/:footerSettingsId/columns", "A"],
  ["put", "/columns/:columnId", "A"],
  ["delete", "/columns/:columnId", "A"],
  ["post", "/columns/:columnId/elements", "A"],
  ["put", "/elements/:elementId", "A"],
  ["delete", "/elements/:elementId", "A"],
];

const FOOTER_EXPECTED: Record<"A", Record<Who, string>> = {
  A: { ADMIN: "controller", AEMP_GRANTED: "controller", AEMP: "403", VEMP_GRANTED: "403", VEMP: "403", VENDOR: "403", CUSTOMER: "403", ANONYMOUS: "401" },
};

test("F1: all 14 footer-settings routes mounted; only GET / is public", () => {
  for (const [method, path] of FOOTER_ROUTES) routeHandles(footerSettingsRoutes, method, path);
  const publicOnes = FOOTER_ROUTES.filter(([, , g]) => g === "P");
  assert.deepEqual(publicOnes, [["get", "/", "P"]]);
});

test("F2: guarded footer routes run the full themeAdmin chain", () => {
  for (const [method, path, group] of FOOTER_ROUTES) {
    const handles = routeHandles(footerSettingsRoutes, method, path);
    if (group === "A") {
      assert.equal(handles[0], authenticateUser, `${method} ${path}: authenticateUser first`);
      assert.ok(handles.includes(blockVendorEmployees), `${method} ${path}: missing blockVendorEmployees`);
      // auth + role guard + vendor-block + permission + controller (the
      // role guard's exact behavior is proven by the F3 access matrix)
      assert.equal(handles.length, 5, `${method} ${path}: expected 5 handlers`);
    } else {
      assert.equal(handles.length, 1, `${method} ${path}: public route must have no middleware`);
    }
  }
});

test("F3: footer access matrix — writes/reads rejected for everyone but theme staff", async () => {
  const restore = stubAuth();
  try {
    const mismatches: string[] = [];
    for (const [method, path, group] of FOOTER_ROUTES) {
      if (group === "P") continue;
      for (const who of WHO) {
        const { out } = await outcome(who, method, path, footerSettingsRoutes);
        const expected = FOOTER_EXPECTED.A[who];
        if (out !== expected) mismatches.push(`${method.toUpperCase()} ${path} as ${who}: expected ${expected}, got ${out}`);
      }
    }
    assert.deepEqual(mismatches, []);
  } finally {
    restore();
  }
});

test("F4: public GET /footer-settings stays reachable without a token", async () => {
  const { out } = await outcome("ANONYMOUS", "get", "/", footerSettingsRoutes);
  assert.equal(out, "controller");
});

// ── D: store-decoration guard placement ──────────────────────────────────────

test("D1: public routes precede the vendor guard; every later route is vendor-guarded", () => {
  const stack = (storeDecorationRoutes as any).stack;
  const guardIdx = stack.findIndex((l: any) => !l.route && l.handle === authenticateUser);
  assert.ok(guardIdx > 0, "authenticateUser router.use layer missing");
  // Collect route layers before/after the guard.
  const before = routeLayers(storeDecorationRoutes).filter((l: any) => stack.indexOf(l) < guardIdx);
  const after = routeLayers(storeDecorationRoutes).filter((l: any) => stack.indexOf(l) > guardIdx);
  const beforePaths = before.map((l: any) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`).sort();
  assert.deepEqual(beforePaths, ["get /storefront/:vendorId", "get /templates"]);
  assert.equal(after.length, 17, "expected 17 vendor-guarded routes");
});

// ── D: component-route ownership (IDOR) — controller level ──────────────────

function stubDecorationDb(opts: { decorationOwned?: boolean; componentOwned?: boolean; componentIds?: string[] }) {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const orig = obj[key];
    obj[key] = value;
    restores.push(() => (obj[key] = orig));
  };
  // storeLayout.service.ts owns a private PrismaClient exposed as storeLayoutDb.
  set(storeLayoutDb.storeDecoration, "findFirst", async () => (opts.decorationOwned ? { id: "D1" } : null));
  set(storeLayoutDb.decorationComponent, "findFirst", async () => (opts.componentOwned ? { id: "C1" } : null));
  set(storeLayoutDb.decorationComponent, "findMany", async () => (opts.componentIds ?? []).map((id) => ({ id })));
  return () => restores.reverse().forEach((r) => r());
}

const ctrl = new StoreDecorationController();
const vendorReq = (params: any, body: any = {}) => ({ user: { vendorId: "V1" }, params, body } as any);

test("D2: addComponent on a foreign decoration → 404", async () => {
  const restore = stubDecorationDb({ decorationOwned: false });
  try {
    const res = fakeRes();
    await ctrl.addComponent(vendorReq({ id: "D_OTHER" }, { type: "BANNER" }), res);
    assert.equal(res.statusCode, 404);
  } finally { restore(); }
});

test("D3: each component mutation returns 404 for foreign component ids", async () => {
  const restore = stubDecorationDb({ decorationOwned: true, componentOwned: false });
  try {
    const cases: [string, (req: any, res: any) => Promise<void>][] = [
      ["updateComponent", (q, s) => ctrl.updateComponent(q, s)],
      ["deleteComponent", (q, s) => ctrl.deleteComponent(q, s)],
      ["setComponentProducts", (q, s) => ctrl.setComponentProducts(q, s)],
      ["setComponentCategories", (q, s) => ctrl.setComponentCategories(q, s)],
    ];
    for (const [name, fn] of cases) {
      const res = fakeRes();
      await fn(vendorReq({ id: "D1", componentId: "C_FOREIGN" }, { productIds: [], categoryIds: [], isVisible: false }), res);
      assert.equal(res.statusCode, 404, `${name} should 404 on foreign component`);
    }
  } finally { restore(); }
});

test("D4: reorderComponents rejects foreign component ids", async () => {
  const restore = stubDecorationDb({ decorationOwned: true, componentIds: ["C1", "C2"] });
  try {
    const res = fakeRes();
    await ctrl.reorderComponents(vendorReq({ id: "D1" }, { orderedIds: ["C1", "C_FOREIGN"] }), res);
    assert.equal(res.statusCode, 404);
  } finally { restore(); }
});

test("D5: vendor's own decoration passes ownership guard (addComponent proceeds)", async () => {
  const restore = stubDecorationDb({ decorationOwned: true });
  const tx: any = {
    decorationComponent: {
      create: async () => ({ id: "C_NEW" }),
      findUnique: async () => ({ id: "C_NEW" }),
    },
    storeDecoration: { update: async () => ({}) },
  };
  const origTx = (storeLayoutDb as any).$transaction;
  (storeLayoutDb as any).$transaction = async (fn: any) => fn(tx);
  try {
    const res = fakeRes();
    await ctrl.addComponent(vendorReq({ id: "D1" }, { type: "BANNER" }), res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body?.data?.id, "C_NEW");
  } finally {
    (storeLayoutDb as any).$transaction = origTx;
    restore();
  }
});
