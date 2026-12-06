// src/services/storefront-theme.service.ts
//
// Storefront theme (header, navigation, trust cards, per-page layout ids):
// draft / published / previous-published in the existing `settings` table via
// the shared VersionedSettingService. Own keys and advisory-lock id so it
// cannot block or overwrite the homepage, product-card, vendor-policy or
// palette systems.
import { getDefaultStorefrontThemeConfig } from '../constants/storefront-theme.defaults.ts';
import {
  validateStorefrontThemeConfig,
  type StorefrontThemeConfig,
} from '../validators/storefront-theme.validator.ts';
import { VersionedSettingService } from './versioned-setting.service.ts';

export const STOREFRONT_THEME_KEYS = {
  published: 'storefront-theme.published',
  draft: 'storefront-theme.draft',
  previous: 'storefront-theme.published.previous',
} as const;

/** Arbitrary constant identifying "storefront theme writes" for pg_advisory_xact_lock. */
export const STOREFRONT_THEME_LOCK_ID = 4206005;

export const storefrontThemeService = new VersionedSettingService<StorefrontThemeConfig>({
  label: 'storefront-theme',
  keys: STOREFRONT_THEME_KEYS,
  lockId: STOREFRONT_THEME_LOCK_ID,
  validate: validateStorefrontThemeConfig,
  defaults: getDefaultStorefrontThemeConfig,
});
