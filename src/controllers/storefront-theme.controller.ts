// controllers/storefront-theme.controller.ts
//
// Storefront theme endpoints (/api/themes/storefront…). The six lifecycle
// handlers are the shared versioned-setting handlers; navSuggestions is the
// read-only live-data picker feed for the header editor.
import type { Request, Response } from 'express';
import { storefrontThemeService } from '../services/storefront-theme.service.ts';
import { buildNavSuggestions } from '../services/storefront-nav-suggestions.service.ts';
import type { StorefrontThemeConfig } from '../validators/storefront-theme.validator.ts';
import { VersionedSettingController } from './versioned-setting.controller.ts';

export class StorefrontThemeController extends VersionedSettingController<StorefrontThemeConfig> {
  constructor() {
    super(storefrontThemeService, { noun: 'storefront theme' });
  }

  /** Read-only nav suggestions from live catalog data (ADMIN). Never writes. */
  async navSuggestions(_req: Request, res: Response) {
    try {
      res.json({ success: true, data: await buildNavSuggestions() });
    } catch (error) {
      console.error('[storefront-theme] Failed to build nav suggestions:', error);
      res.status(500).json({ success: false, error: 'Failed to build nav suggestions' });
    }
  }
}

export const storefrontThemeController = new StorefrontThemeController();
