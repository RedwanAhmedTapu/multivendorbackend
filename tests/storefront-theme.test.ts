// tests/storefront-theme.test.ts
//
// Phase 1 (storefront theme / header layout) — schema + versioned-setting
// lifecycle + the read-only nav-suggestion feed. DB-free: Prisma's `setting`
// delegate and prismaDirect.$transaction are replaced with an in-memory store
// (same approach as tests/product-card-config.test.ts); the suggestion feed
// runs on stubbed product/category/brand delegates.
//   npx tsx --test tests/storefront-theme.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { prisma, prismaDirect } from "../src/config/prisma.ts";
import {
  storefrontThemeService,
  STOREFRONT_THEME_KEYS,
  STOREFRONT_THEME_LOCK_ID,
} from "../src/services/storefront-theme.service.ts";
import { buildNavSuggestions } from "../src/services/storefront-nav-suggestions.service.ts";
import { HOMEPAGE_CONFIG_KEYS, HOMEPAGE_CONFIG_LOCK_ID } from "../src/services/homepage-config.service.ts";
import { PRODUCT_CARD_CONFIG_KEYS, PRODUCT_CARD_CONFIG_LOCK_ID } from "../src/services/product-card-config.service.ts";
import { VersionedSettingError } from "../src/services/versioned-setting.service.ts";
import { getDefaultStorefrontThemeConfig } from "../src/constants/storefront-theme.defaults.ts";
import {
  STOREFRONT_THEME_LIMITS,
  validateStorefrontThemeConfig,
} from "../src/validators/storefront-theme.validator.ts";

// ── in-memory settings table ────────────────────────────────────────────────

type Row = { key: string; value: unknown; updatedAt: Date };

function fakeSettings(opts: { failUpsertKey?: string } = {}) {
  const rows = new Map<string, Row>();
  const log: string[] = [];
  const lockIds: unknown[] = [];
  let clock = Date.UTC(2026, 10, 21);
  const delegate = {
    findUnique: async ({ where }: any) => {
      const r = rows.get(where.key);
      return r ? { value: structuredClone(r.value), updatedAt: r.updatedAt } : null;
    },
    upsert: async ({ where, create, update }: any) => {
      log.push(`upsert:${where.key}`);
      if (opts.failUpsertKey === where.key) throw new Error(`simulated failure writing ${where.key}`);
      const existing = rows.get(where.key);
      const row: Row = {
        key: where.key,
        value: structuredClone(existing ? update.value : create.value),
        updatedAt: new Date((clock += 1000)),
      };
      rows.set(where.key, row);
      return { updatedAt: row.updatedAt };
    },
  };
  const s = prisma as any;
  const d = prismaDirect as any;
  const original = { setting: s.setting, $transaction: s.$transaction, direct$transaction: d.$transaction };
  const tx = {
    setting: delegate,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      log.push(`lock:${strings.join("?")}`);
      lockIds.push(...values);
      return [{ locked: 1 }];
    },
  };
  Object.defineProperty(s, "setting", { value: delegate, configurable: true, writable: true });
  s.$transaction = async () => assert.fail("storefront theme writes must use prismaDirect.$transaction");
  d.$transaction = async (fn: any) => {
    log.push("tx:begin");
    const snapshot = new Map([...rows].map(([k, v]) => [k, { ...v, value: structuredClone(v.value) }]));
    try {
      const out = await fn(tx);
      log.push("tx:commit");
      return out;
    } catch (e) {
      rows.clear();
      snapshot.forEach((v, k) => rows.set(k, v));
      log.push("tx:rollback");
      throw e;
    }
  };
  return {
    rows,
    log,
    lockIds,
    seed: (key: string, value: unknown) => rows.set(key, { key, value: structuredClone(value), updatedAt: new Date((clock += 1000)) }),
    restore: () => {
      Object.defineProperty(s, "setting", { value: original.setting, configurable: true, writable: true });
      s.$transaction = original.$transaction;
      d.$transaction = original.direct$transaction;
    },
  };
}

const cfg = () => getDefaultStorefrontThemeConfig();
const withNavbar = (variant: "modern" | "default" | "minimal") => {
  const c = cfg();
  c.header.navbar.variant = variant;
  return c;
};
const navbarOf = (rows: Map<string, Row>, key: string) => (rows.get(key)!.value as any).header.navbar.variant;

async function rejectsWith(p: Promise<unknown>, status: number, code: string) {
  await assert.rejects(p, (e: any) => {
    assert.ok(e instanceof VersionedSettingError, `expected VersionedSettingError, got ${e}`);
    assert.equal(e.status, status);
    assert.equal(e.code, code);
    return true;
  });
}

// ── schema & defaults ───────────────────────────────────────────────────────

test("defaults are valid, seeded with today's trust copy and empty navigation", () => {
  const v = validateStorefrontThemeConfig(cfg());
  assert.ok(v.ok, JSON.stringify(!v.ok && v.issues));
  const c = cfg();
  assert.equal(c.header.topbar.enabled, false, "topbar is opt-in; today's modern header has none");
  assert.equal(c.header.navbar.variant, "modern", "today's layout_1 header");
  assert.equal(c.navigation.items.length, 0, "no nav items until an admin picks them");
  assert.equal(c.trustCards.length, 6);
  assert.equal(c.pages.checkout.visualOnly, true);
  assert.equal(c.theme.paletteId, null);
  // Fresh copy every call.
  c.trustCards[0].title = "Changed";
  assert.equal(cfg().trustCards[0].title, "Competitive Price");
});

test("invalid configs are rejected: enums, limits, ids, links, logic keys", () => {
  const cases: [string, (c: any) => void][] = [
    ["unknown navbar variant", (c) => (c.header.navbar.variant = "classic")],
    ["unknown drawer variant", (c) => (c.header.drawer.variant = "popover")],
    ["drawer maxItems too low", (c) => (c.header.drawer.maxItems = 3)],
    ["unknown list layout", (c) => (c.pages.productListing.layout = "masonry")],
    ["checkout not visual-only", (c) => (c.pages.checkout.visualOnly = false)],
    ["checkout deliveryCharge", (c) => (c.pages.checkout.deliveryCharge = 60)],
    ["home layout unknown", (c) => (c.pages.home.layout = "layout_4")],
    ["duplicate trust card id", (c) => (c.trustCards[1].id = c.trustCards[0].id)],
    ["unknown tone", (c) => (c.trustCards[0].tone = "brand")],
    ["unknown icon", (c) => (c.trustCards[0].icon = "rocket")],
    ["markup in title", (c) => (c.trustCards[0].title = "<b>Price</b>")],
    ["javascript: link", (c) => (c.trustCards[0].href = "javascript:alert(1)")],
    ["protocol-relative link", (c) => (c.trustCards[0].href = "//evil.example")],
    ["bad item id", (c) => c.navigation.items.push({ id: "Bad ID", label: "X", href: "/x", kind: "page", badge: null, children: [] })],
    ["unknown nav kind", (c) => c.navigation.items.push({ id: "x1", label: "X", href: "/x", kind: "collection", badge: null, children: [] })],
    ["too many top-level links", (c) => {
      for (let i = 0; i < STOREFRONT_THEME_LIMITS.navTopLevel + 1; i++) {
        c.navigation.items.push({ id: `i${i}`, label: `Item ${i}`, href: `/p/${i}`, kind: "page", badge: null, children: [] });
      }
    }],
    ["too many trust cards", (c) => {
      for (let i = 0; i < 3; i++) c.trustCards.push({ ...c.trustCards[0], id: `extra-${i}` });
    }],
    ["duplicate section id", (c) => {
      const section = { id: "s1", type: "footer", variant: "standard", enabled: true, settings: {}, visibility: { mobile: true, tablet: true, desktop: true } };
      c.pages.home.sections.push(section, { ...section });
    }],
    ["root css", (c) => (c.customCss = "body{display:none}")],
    ["unknown root key", (c) => (c.footer = {})],
  ];
  for (const [name, mutate] of cases) {
    const c: any = cfg();
    mutate(c);
    assert.equal(validateStorefrontThemeConfig(c).ok, false, name);
  }
  const versioned: any = cfg();
  versioned.schemaVersion = 2;
  const v = validateStorefrontThemeConfig(versioned);
  assert.equal(!v.ok && v.code, "UNSUPPORTED_SCHEMA_VERSION");
});

test("valid sections and nested links pass", () => {
  const c: any = cfg();
  c.header.topbar = {
    enabled: true,
    variant: "announcement",
    message: "Eid sale — free delivery over ৳2000",
    leftLinks: [{ id: "about", label: "About Us", href: "/about" }],
    rightLinks: [{ id: "track", label: "Track Order", href: "/track" }],
    showLanguage: true,
    phone: "+880 1700-000000",
  };
  c.navigation.items.push({
    id: "men",
    label: "Men",
    href: "/category/men",
    kind: "category",
    badge: "New",
    children: [{ id: "shirts", label: "Shirts", href: "/category/shirts" }],
  });
  c.trustCards[0].href = "tel:+8801700000000";
  c.pages.home.sections.push({
    id: "grid-1",
    type: "productGrid",
    variant: "standard",
    enabled: true,
    visibility: { mobile: true, tablet: true, desktop: true },
    settings: { source: "featured", title: "Featured", subtitle: null, limit: 8, columns: { mobile: 2, tablet: 4, desktop: 4 }, showSeeAll: true },
  });
  const v = validateStorefrontThemeConfig(c);
  assert.ok(v.ok, JSON.stringify(!v.ok && v.issues));
});

// ── workflow (shared versioned-setting service) ─────────────────────────────

test("public read: defaults when nothing is stored, fallback when invalid; never writes", async () => {
  const db = fakeSettings();
  try {
    let r = await storefrontThemeService.getPublished();
    assert.equal(r.source, "default");
    assert.deepEqual(r.config, cfg());
    db.seed(STOREFRONT_THEME_KEYS.published, { schemaVersion: 1, header: { navbar: { variant: "neon" } } });
    const warn = console.warn;
    console.warn = () => {};
    try {
      r = await storefrontThemeService.getPublished();
    } finally {
      console.warn = warn;
    }
    assert.equal(r.source, "fallback");
    assert.deepEqual(r.config, cfg());
    assert.ok(!db.log.some((l) => l.startsWith("upsert") || l.startsWith("tx")));
  } finally {
    db.restore();
  }
});

test("draft → publish → publish → restore works under its own keys and advisory lock", async () => {
  const db = fakeSettings();
  try {
    await rejectsWith(storefrontThemeService.publish(), 409, "NO_DRAFT");
    await storefrontThemeService.saveDraft({ config: withNavbar("minimal") });
    assert.equal(db.rows.has(STOREFRONT_THEME_KEYS.published), false, "saving a draft never publishes");
    await storefrontThemeService.publish();
    await storefrontThemeService.saveDraft({ config: withNavbar("default") });
    const p = await storefrontThemeService.publish();
    assert.equal(p.previousSaved, true);
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.published), "default");
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.previous), "minimal");
    const r = await storefrontThemeService.restorePrevious();
    assert.equal(r.reversible, true);
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.published), "minimal");
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.previous), "default");
    assert.ok(db.lockIds.length > 0 && db.lockIds.every((id) => id === STOREFRONT_THEME_LOCK_ID));
  } finally {
    db.restore();
  }
});

test("the three settings are isolated: distinct keys and lock ids", () => {
  assert.equal(STOREFRONT_THEME_LOCK_ID, 4206005);
  const ids = [HOMEPAGE_CONFIG_LOCK_ID, PRODUCT_CARD_CONFIG_LOCK_ID, STOREFRONT_THEME_LOCK_ID];
  assert.equal(new Set(ids).size, 3);
  const keys = [
    ...Object.values(HOMEPAGE_CONFIG_KEYS),
    ...Object.values(PRODUCT_CARD_CONFIG_KEYS),
    ...Object.values(STOREFRONT_THEME_KEYS),
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(Object.values(STOREFRONT_THEME_KEYS).every((k) => k.startsWith("storefront-theme.")));
});

test("invalid drafts never overwrite the last valid draft; stale saves get 409", async () => {
  const db = fakeSettings();
  try {
    const first = await storefrontThemeService.saveDraft({ config: withNavbar("minimal"), expectedUpdatedAt: null });
    const good = structuredClone(db.rows.get(STOREFRONT_THEME_KEYS.draft));
    const bad: any = withNavbar("minimal");
    bad.trustCards[0].href = "javascript:alert(1)";
    await rejectsWith(storefrontThemeService.saveDraft({ config: bad }), 422, "INVALID_CONFIG");
    await rejectsWith(storefrontThemeService.saveDraft({ config: { ...cfg(), schemaVersion: 9 } }), 400, "UNSUPPORTED_SCHEMA_VERSION");
    await rejectsWith(storefrontThemeService.saveDraft({ config: cfg(), key: "homepage.published" }), 400, "INVALID_BODY");
    assert.deepEqual(db.rows.get(STOREFRONT_THEME_KEYS.draft), good);
    await storefrontThemeService.saveDraft({ config: withNavbar("default"), expectedUpdatedAt: first.updatedAt.toISOString() });
    await rejectsWith(
      storefrontThemeService.saveDraft({ config: withNavbar("modern"), expectedUpdatedAt: first.updatedAt.toISOString() }),
      409,
      "DRAFT_CONFLICT",
    );
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.draft), "default");
  } finally {
    db.restore();
  }
});

test("publish is version-checked; discard/reset only touch the draft; restore with no previous is 404", async () => {
  const db = fakeSettings();
  try {
    const mine = await storefrontThemeService.saveDraft({ config: withNavbar("minimal"), expectedUpdatedAt: null });
    await storefrontThemeService.saveDraft({ config: withNavbar("default") });
    await rejectsWith(storefrontThemeService.publish({ expectedDraftUpdatedAt: mine.updatedAt.toISOString() }), 409, "DRAFT_CONFLICT");
    assert.equal(db.rows.has(STOREFRONT_THEME_KEYS.published), false, "a stale publish writes nothing");
    const current = db.rows.get(STOREFRONT_THEME_KEYS.draft)!.updatedAt.toISOString();
    await storefrontThemeService.publish({ expectedDraftUpdatedAt: current });
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.published), "default");

    await storefrontThemeService.saveDraft({ config: withNavbar("modern") });
    const d = await storefrontThemeService.discardDraft();
    assert.equal(d.source, "published");
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.draft), "default");
    await storefrontThemeService.resetDraftToDefaults();
    assert.deepEqual(db.rows.get(STOREFRONT_THEME_KEYS.draft)!.value, cfg());
    assert.equal(navbarOf(db.rows, STOREFRONT_THEME_KEYS.published), "default", "published untouched");
    await rejectsWith(storefrontThemeService.restorePrevious(), 404, "NO_PREVIOUS");
  } finally {
    db.restore();
  }
});

test("a failure while publishing rolls back — published and previous stay as they were", async () => {
  const db = fakeSettings({ failUpsertKey: STOREFRONT_THEME_KEYS.published });
  try {
    db.seed(STOREFRONT_THEME_KEYS.published, withNavbar("default"));
    db.seed(STOREFRONT_THEME_KEYS.previous, withNavbar("minimal"));
    db.seed(STOREFRONT_THEME_KEYS.draft, withNavbar("modern"));
    const before = structuredClone([...db.rows.entries()]);
    await assert.rejects(storefrontThemeService.publish(), /simulated failure/);
    assert.equal(db.log.at(-1), "tx:rollback");
    assert.deepEqual([...db.rows.entries()], before);
  } finally {
    db.restore();
  }
});

test("public read returns ONLY the published config when a draft and previous exist", async () => {
  const db = fakeSettings();
  try {
    db.seed(STOREFRONT_THEME_KEYS.published, withNavbar("default"));
    db.seed(STOREFRONT_THEME_KEYS.draft, withNavbar("minimal"));
    db.seed(STOREFRONT_THEME_KEYS.previous, withNavbar("modern"));
    const r = await storefrontThemeService.getPublished();
    assert.equal(r.source, "published");
    assert.equal(r.config.header.navbar.variant, "default");
  } finally {
    db.restore();
  }
});

// ── nav suggestion feed (read-only) ─────────────────────────────────────────

function stubNavDb() {
  const restores: (() => void)[] = [];
  const set = (obj: any, key: string, value: any) => {
    const original = obj[key];
    Object.defineProperty(obj, key, { value, configurable: true, writable: true });
    restores.push(() => Object.defineProperty(obj, key, { value: original, configurable: true, writable: true }));
  };
  set(prisma.category, "findMany", async () => [
    { id: "C1", name: "Electronics", slug: "electronics", parentId: null },
    { id: "C2", name: "Phones", slug: "phones", parentId: "C1" },
    { id: "C4", name: "Laptops", slug: "laptops", parentId: "C1" },
    { id: "C3", name: "Empty", slug: "empty", parentId: null },
  ]);
  set(prisma.product, "groupBy", async ({ by }: any) => {
    if (by[0] === "categoryId") {
      return [
        { categoryId: "C2", _count: { _all: 5 } },
        { categoryId: "C4", _count: { _all: 3 } },
      ];
    }
    return [
      { brandId: "B1", _count: { _all: 4 } },
      { brandId: "B2", _count: { _all: 2 } },
      { brandId: "B3", _count: { _all: 1 } },
    ];
  });
  set(prisma.brand, "findMany", async () => [
    { id: "B1", name: "Acme" },
    { id: "B2", name: "Beta & Co" },
  ]);
  // Prove the feed never touches offers or writes anything.
  set(prisma.offer, "findMany", async () => {
    throw new Error("nav suggestions must not query offers");
  });
  set(prisma.setting, "upsert", async () => {
    throw new Error("nav suggestions must not write");
  });
  return () => restores.reverse().forEach((r) => r());
}

test("nav suggestions: category counts include subcategories and zero-product categories are hidden", async () => {
  const restore = stubNavDb();
  try {
    const r = await buildNavSuggestions();
    assert.deepEqual(
      r.categories.map((c) => [c.label, c.productCount, c.meta]),
      [
        ["Electronics", 8, "Top level"],
        ["Phones", 5, "Electronics"],
        ["Laptops", 3, "Electronics"],
      ],
    );
    assert.equal(r.categories.find((c) => c.label === "Empty"), undefined);
    assert.equal(r.categories[0].href, "/category/electronics");
    assert.equal(r.totals.activeProducts, 8);
    assert.equal(r.totals.categories, 3);
  } finally {
    restore();
  }
});

test("nav suggestions: brand links use the /products?brands= filter and encode names", async () => {
  const restore = stubNavDb();
  try {
    const r = await buildNavSuggestions();
    assert.deepEqual(
      r.brands.map((b) => [b.label, b.href, b.productCount]),
      [
        ["Acme", "/products?brands=Acme", 4],
        ["Beta & Co", "/products?brands=Beta%20%26%20Co", 2],
      ],
    );
    assert.equal(r.totals.brands, 2);
  } finally {
    restore();
  }
});

test("nav suggestions: static pages are verified routes; offer absence is documented", async () => {
  const restore = stubNavDb();
  try {
    const r = await buildNavSuggestions();
    assert.deepEqual(
      r.pages.map((p) => p.href),
      ["/", "/products", "/about", "/help-center", "/track", "/terms-condition"],
    );
    assert.equal(r.pages.find((p) => p.href === "/products")!.productCount, 8);
    assert.equal(r.pages.find((p) => p.href === "/about")!.productCount, null);
    assert.ok(r.notes.some((n) => n.includes("Offer links")));
    assert.ok(!Number.isNaN(Date.parse(r.generatedAt)));
  } finally {
    restore();
  }
});
