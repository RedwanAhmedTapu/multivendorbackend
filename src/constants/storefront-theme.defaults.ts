// src/constants/storefront-theme.defaults.ts
//
// Editor seed for the storefront theme. NOT applied to the storefront by
// itself: with nothing published the storefront keeps its legacy header and
// layouts (frontend model.legacyNavbarVariant). Trust cards mirror today's
// hardcoded BenefitsSection copy.
//
// Twin of multivendorsite/src/lib/storefront-theme/defaults.ts — the contract
// test asserts both are deep-equal.
import { STOREFRONT_THEME_SCHEMA_VERSION, type StorefrontThemeConfig } from '../validators/storefront-theme.validator.ts';

/** Fresh copy on every call — callers may mutate it safely. */
export function getDefaultStorefrontThemeConfig(): StorefrontThemeConfig {
  return {
    schemaVersion: STOREFRONT_THEME_SCHEMA_VERSION,
    header: {
      topbar: {
        enabled: false,
        variant: 'classic',
        message: null,
        leftLinks: [],
        rightLinks: [],
        showLanguage: true,
        phone: null,
        height: 'normal',
      },
      navbar: {
        variant: 'modern',
        sticky: true,
        showSearch: true,
        showCategoryMenu: true,
        height: 'normal',
      },
      drawer: {
        variant: 'slide',
        maxItems: 12,
      },
    },
    navigation: {
      items: [],
    },
    trustCards: [
      { id: 'competitive-price', icon: 'tag', title: 'Competitive Price', subtitle: 'Best prices every day', href: null, tone: 'danger' },
      { id: 'authentic-products', icon: 'award', title: 'Authentic Products', subtitle: 'Brand warranty', href: null, tone: 'primary' },
      { id: 'fast-shipping', icon: 'truck', title: 'Fast Shipping', subtitle: 'Fast and reliable delivery', href: null, tone: 'info' },
      { id: 'secure-payments', icon: 'shield', title: 'Secure Payments', subtitle: 'Safe transactions', href: null, tone: 'success' },
      { id: 'easy-returns', icon: 'returns', title: 'Easy Returns', subtitle: 'Hassle-free returns', href: null, tone: 'warning' },
      { id: 'expert-service', icon: 'headset', title: 'Expert Service', subtitle: 'Chat or call us anytime', href: null, tone: 'info' },
    ],
    pages: {
      home: { layout: 'layout_1', sections: [] },
      productListing: { layout: 'sidebar' },
      product: { layout: 'classic' },
      cart: { layout: 'two-column' },
      checkout: { layout: 'single-column', visualOnly: true },
    },
    theme: {
      paletteId: null,
    },
    layout: {
      container: 'standard',
      spacing: 'standard',
    },
  };
}
