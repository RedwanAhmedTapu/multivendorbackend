// src/validators/storefront-theme.validator.ts
//
// Versioned, allow-listed schema for the STOREFRONT THEME — header (topbar,
// navbar, mobile drawer), navigation links, trust cards and the per-page
// layout ids. Stored as a JSON value in the existing `settings` table through
// VersionedSettingService (no model, no migration).
//
// Twin of multivendorsite/src/lib/storefront-theme/schema.ts; the contract
// test keeps defaults and normalization identical on both sides.
//
// Safety rules (same as the homepage / product-card configs):
//   - every object is strict; unknown keys are rejected;
//   - all enums are fixed lists (registry.ts on the frontend);
//   - text is plain (no markup / control characters);
//   - links are internal paths, #anchors, https, mailto or tel — never
//     javascript: or protocol-relative //host;
//   - icons and tones are curated keys, colors come from the palette system;
//   - checkout layout carries `visualOnly: true` literally: the contract has
//     no key that could affect order/payment/delivery logic.
import { z } from 'zod';
import type { SettingValidation } from './versioned-setting.validator.ts';

export const STOREFRONT_THEME_SCHEMA_VERSION = 1 as const;

export const TOPBAR_VARIANTS = ['classic', 'announcement', 'contact'] as const;
export const NAVBAR_VARIANTS = ['modern', 'default', 'minimal'] as const;
export const DRAWER_VARIANTS = ['slide', 'fullscreen', 'accordion'] as const;
export const NAV_ITEM_KINDS = ['category', 'brand', 'offer', 'page'] as const;
export const TRUST_ICON_KEYS = [
  'tag', 'award', 'truck', 'shield', 'returns', 'headset', 'lock', 'gift', 'star', 'clock', 'card', 'package',
] as const;
export const TRUST_TONES = ['primary', 'success', 'warning', 'danger', 'info', 'neutral'] as const;
export const HOME_LAYOUTS = ['layout_1', 'layout_2', 'layout_3'] as const;
export const PRODUCT_LISTING_LAYOUTS = ['sidebar', 'top-filter', 'compact'] as const;
export const PRODUCT_LAYOUTS = ['classic', 'gallery-left', 'sticky-buybox'] as const;
export const CART_LAYOUTS = ['two-column', 'single-column'] as const;
export const CHECKOUT_LAYOUTS = ['single-column', 'two-column'] as const;
export const PRODUCT_SOURCES = ['flashSale', 'featured', 'newArrivals', 'trending', 'bestSelling', 'discounted'] as const;
export const HERO_VARIANTS = ['slider-panel', 'rounded-banner', 'full-bleed', 'split-promo', 'compact-banner'] as const;
export const HERO_HEIGHTS = ['compact', 'standard', 'tall'] as const;
export const CATEGORY_STRIP_VARIANTS = ['circles', 'tiles', 'horizontal-nav', 'mosaic'] as const;
export const CATEGORY_SOURCES = ['top-level', 'featured'] as const;
export const TRUST_STRIP_VARIANTS = ['strip', 'cards', 'compact', 'gradient'] as const;
export const PRODUCT_GRID_VARIANTS = ['standard', 'dense', 'showcase'] as const;
export const FOOTER_VARIANTS = ['standard'] as const;
// Layout presets (Phase 4): enums only, never raw px/rem/% values. Unknown
// values fall back to undefined (= today's rendering) via `.catch(undefined)`.
export const HEIGHT_PRESETS = ['compact', 'normal', 'comfortable'] as const;
export const CONTAINER_WIDTHS = ['full', 'wide', 'standard', 'narrow'] as const;
export const SECTION_SPACINGS = ['compact', 'standard', 'spacious', 'boxed'] as const;

export const STOREFRONT_THEME_LIMITS = {
  topbarLeftLinks: 6,
  topbarRightLinks: 4,
  navTopLevel: 12,
  navChildren: 10,
  trustCards: 8,
  homeSections: 20,
  label: 40,
  subtitle: 80,
  message: 160,
  badge: 12,
  phone: 24,
  href: 300,
} as const;

const LIMITS = STOREFRONT_THEME_LIMITS;

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'ID must be lowercase letters, digits, - or _');
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^[^<>{}\u0000-\u001F\u007F]*$/, 'Plain text only (no markup or control characters)');
const requiredText = (max: number) => plainText(max).min(1, 'Required');
const href = z
  .string()
  .trim()
  .max(LIMITS.href)
  .regex(
    /^(?:\/(?!\/)[^\s<>"']*|#[^\s<>"']*|https:\/\/[^\s<>"']+|mailto:[^\s<>"']+|tel:[+0-9 ()-]{3,24})$/,
    'Use a relative path (/…), #anchor, https://…, mailto: or tel:',
  );
const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const simpleLinkSchema = z.strictObject({
  id,
  label: requiredText(LIMITS.label),
  href,
});

// Preset enums added later are optional AND tolerate unknown values: an
// unrecognised preset falls back to undefined (= today's rendering) instead of
// rejecting the whole config. Strictness still applies to key names/types.
const optionalPreset = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).optional().catch(undefined);

export const topbarSchema = z.strictObject({
  enabled: z.boolean(),
  variant: z.enum(TOPBAR_VARIANTS),
  message: plainText(LIMITS.message).nullable(),
  leftLinks: z.array(simpleLinkSchema).max(LIMITS.topbarLeftLinks),
  rightLinks: z.array(simpleLinkSchema).max(LIMITS.topbarRightLinks),
  showLanguage: z.boolean(),
  phone: z.string().trim().regex(/^[+0-9 ()-]{3,24}$/, 'Phone may only contain digits, +, spaces, ( ) and -').nullable(),
  height: optionalPreset(HEIGHT_PRESETS),
});

export const navbarSchema = z.strictObject({
  variant: z.enum(NAVBAR_VARIANTS),
  sticky: z.boolean(),
  showSearch: z.boolean(),
  showCategoryMenu: z.boolean(),
  height: optionalPreset(HEIGHT_PRESETS),
});

export const drawerSchema = z.strictObject({
  variant: z.enum(DRAWER_VARIANTS),
  maxItems: int(4, 24),
});

export const navItemSchema = z.strictObject({
  id,
  label: requiredText(LIMITS.label),
  href,
  kind: z.enum(NAV_ITEM_KINDS),
  badge: plainText(LIMITS.badge).nullable(),
  children: z.array(simpleLinkSchema).max(LIMITS.navChildren),
});

const visibility = z.strictObject({ mobile: z.boolean(), tablet: z.boolean(), desktop: z.boolean() });

// enabled/visibility are optional so every Phase 1 config (and every published
// draft) stays valid; omitted means enabled and visible on all devices.
export const trustCardSchema = z.strictObject({
  id,
  icon: z.enum(TRUST_ICON_KEYS),
  title: requiredText(LIMITS.label),
  subtitle: plainText(LIMITS.subtitle),
  href: href.nullable(),
  tone: z.enum(TRUST_TONES),
  enabled: z.boolean().optional(),
  visibility: visibility.optional(),
});

const sectionBase = { id, enabled: z.boolean(), visibility };
const emptySettings = z.record(z.string(), z.never());

export const homeSectionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...sectionBase,
    type: z.literal('hero'),
    variant: z.enum(HERO_VARIANTS),
    // arrows/dots/height optional: older hero sections stay valid; omitted
    // means arrows + dots on and the standard height.
    settings: z.strictObject({
      autoplay: z.boolean(),
      intervalMs: int(2000, 10000),
      arrows: z.boolean().optional(),
      dots: z.boolean().optional(),
      height: z.enum(HERO_HEIGHTS).optional(),
    }),
  }),
  z.strictObject({
    ...sectionBase,
    type: z.literal('categoryStrip'),
    variant: z.enum(CATEGORY_STRIP_VARIANTS),
    settings: z.strictObject({
      title: plainText(LIMITS.label).nullable(),
      subtitle: plainText(LIMITS.subtitle).nullable(),
      maxItems: int(4, 48),
      source: z.enum(CATEGORY_SOURCES).optional(),
      showProductCount: z.boolean().optional(),
      hideEmpty: z.boolean().optional(),
      // Optional explicit pick (Phase 4); ids that no longer exist render nothing.
      categoryIds: z.array(z.string().trim().min(1).max(64)).max(48).optional(),
    }),
  }),
  z.strictObject({
    ...sectionBase,
    type: z.literal('trustStrip'),
    variant: z.enum(TRUST_STRIP_VARIANTS),
    settings: z.strictObject({
      title: plainText(LIMITS.label).nullable(),
      columns: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
    }),
  }),
  z.strictObject({
    ...sectionBase,
    type: z.literal('productGrid'),
    variant: z.enum(PRODUCT_GRID_VARIANTS),
    settings: z.strictObject({
      source: z.enum(PRODUCT_SOURCES),
      title: requiredText(LIMITS.label),
      subtitle: plainText(LIMITS.subtitle).nullable(),
      limit: int(1, 24),
      columns: z.strictObject({ mobile: int(1, 4), tablet: int(1, 8), desktop: int(1, 8) }),
      showSeeAll: z.boolean(),
    }),
  }),
  z.strictObject({
    ...sectionBase,
    type: z.literal('footer'),
    variant: z.enum(FOOTER_VARIANTS),
    settings: emptySettings,
  }),
]);

const uniqueIds = <T extends { id: string }>(items: T[], what: string) => {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    if (seen.has(items[i].id)) return { path: [i, 'id'] as (string | number)[], message: `Duplicate ${what} id "${items[i].id}"` };
    seen.add(items[i].id);
  }
  return null;
};

const layoutOverrideSchema = z.strictObject({
  header: z
    .strictObject({
      topbar: topbarSchema.optional(),
      navbar: navbarSchema.optional(),
      drawer: drawerSchema.optional(),
    })
    .optional(),
  home: z
    .strictObject({
      sections: z
        .array(homeSectionSchema)
        .max(LIMITS.homeSections)
        .superRefine((sections, ctx) => {
          const dupe = uniqueIds(sections, 'section');
          if (dupe) ctx.addIssue({ code: 'custom', path: dupe.path, message: dupe.message });
        })
        .optional(),
      container: optionalPreset(CONTAINER_WIDTHS),
      spacing: optionalPreset(SECTION_SPACINGS),
    })
    .optional(),
});

export const storefrontThemeConfigSchema = z.strictObject({
  schemaVersion: z.literal(STOREFRONT_THEME_SCHEMA_VERSION),
  header: z.strictObject({ topbar: topbarSchema, navbar: navbarSchema, drawer: drawerSchema }),
  navigation: z
    .strictObject({ items: z.array(navItemSchema).max(LIMITS.navTopLevel) })
    .superRefine((nav, ctx) => {
      const dupe = uniqueIds(nav.items, 'navigation item');
      if (dupe) ctx.addIssue({ code: 'custom', path: ['items', ...dupe.path], message: dupe.message });
    }),
  trustCards: z
    .array(trustCardSchema)
    .max(LIMITS.trustCards)
    .superRefine((cards, ctx) => {
      const dupe = uniqueIds(cards, 'trust card');
      if (dupe) ctx.addIssue({ code: 'custom', path: dupe.path, message: dupe.message });
    }),
  pages: z.strictObject({
    home: z
      .strictObject({ layout: z.enum(HOME_LAYOUTS), sections: z.array(homeSectionSchema).max(LIMITS.homeSections) })
      .superRefine((home, ctx) => {
        const dupe = uniqueIds(home.sections, 'section');
        if (dupe) ctx.addIssue({ code: 'custom', path: ['sections', ...dupe.path], message: dupe.message });
      }),
    productListing: z.strictObject({ layout: z.enum(PRODUCT_LISTING_LAYOUTS) }),
    product: z.strictObject({ layout: z.enum(PRODUCT_LAYOUTS) }),
    cart: z.strictObject({ layout: z.enum(CART_LAYOUTS) }),
    checkout: z.strictObject({ layout: z.enum(CHECKOUT_LAYOUTS), visualOnly: z.literal(true) }),
  }),
  theme: z.strictObject({
    paletteId: z.string().trim().min(1).max(64).nullable(),
  }),
  // Optional page geometry (Phase 4); unknown preset values fall back.
  layout: z
    .strictObject({
      container: optionalPreset(CONTAINER_WIDTHS),
      spacing: optionalPreset(SECTION_SPACINGS),
    })
    .optional(),
  layoutOverrides: z
    .strictObject({
      layout_1: layoutOverrideSchema.optional(),
      layout_2: layoutOverrideSchema.optional(),
      layout_3: layoutOverrideSchema.optional(),
    })
    .optional(),
});

export type StorefrontThemeConfig = z.infer<typeof storefrontThemeConfigSchema>;
export type StorefrontThemeValidation = SettingValidation<StorefrontThemeConfig>;

export function validateStorefrontThemeConfig(raw: unknown): StorefrontThemeValidation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_CONFIG', message: 'Configuration must be a JSON object' };
  }
  const version = (raw as { schemaVersion?: unknown }).schemaVersion;
  if (version !== STOREFRONT_THEME_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      message: `Unsupported schemaVersion ${JSON.stringify(version ?? null)}; expected ${STOREFRONT_THEME_SCHEMA_VERSION}`,
    };
  }
  const parsed = storefrontThemeConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: 'Storefront theme configuration is invalid',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  return { ok: true, config: parsed.data };
}
