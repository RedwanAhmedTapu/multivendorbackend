// src/constants/theme-palette.defaults.ts
//
// Server-side mirror of the built-in palette catalog
// (multivendorsite/src/lib/palette/presets.ts). The backend cannot import
// frontend files, so the definitions are duplicated here and kept identical by
// tests (frontend `tests/theme-global-palette.test.mjs` asserts the default
// hex set; backend `tests/theme-palette.test.mjs` asserts this file).
//
// This file is the backend's source of truth for:
//   * seeding the preset rows (ensurePresetPalettes)
//   * the public fallback when no palette is published (NEUTRAL_PRESET)
//   * "Reset to Default" (restorePresetDefault republishes NEUTRAL_PRESET)
//
// IMPORTANT — the default palette is FinixMart brand blue, NOT the old shadcn
// neutral: background #F5F8FC, card #FFFFFF, primary #2495E8, primary hover
// #1677C8, tint #E9F2FC, text #172B45, secondary text #71839A, border #E1EAF3,
// success #16A36A, warning #E9A23B, danger #E05252. These values are contract
// (brief §3) and must never drift.
//
// Status colors (success/warning/danger/info) are platform semantics, shared by
// every light preset, so switching the brand palette can never repaint an order
// status. "Professional Dark" keeps the same hue families lifted for contrast.

export interface PresetTokens {
  [token: string]: string;
}

export type PalettePresetId =
  | 'neutral'
  | 'emerald'
  | 'purple'
  | 'ocean'
  | 'orange'
  | 'neutralGray'
  | 'dark';

export interface PalettePresetDefault {
  id: PalettePresetId;
  name: string;
  description: string;
  kind: 'PRESET';
  tokens: PresetTokens;
  darkTokens?: PresetTokens;
}

/** Status group shared by every light preset (identical to the default). */
const SHARED_STATUS: PresetTokens = {
  success: '#16A36A',
  successForeground: '#FFFFFF',
  warning: '#E9A23B',
  warningForeground: '#1E293B',
  danger: '#E05252',
  dangerForeground: '#FFFFFF',
  info: '#2495E8',
  infoForeground: '#FFFFFF',
};

// ── NEUTRAL — "FinixMart Default Blue" (the production brand palette) ───────
export const NEUTRAL_PRESET: PalettePresetDefault = {
  id: 'neutral',
  name: 'FinixMart Default Blue',
  description: 'The original FinixMart look — brand blue on a light mist canvas.',
  kind: 'PRESET',
  tokens: {
    background: '#F5F8FC',
    text: '#172B45',
    card: '#FFFFFF',
    cardForeground: '#172B45',
    surface: '#FFFFFF',
    surfaceForeground: '#172B45',
    primary: '#2495E8',
    primaryForeground: '#FFFFFF',
    primaryHover: '#1677C8',
    primaryActive: '#1573BD',
    primaryTint: '#E9F2FC',
    primaryDark: '#172B45',
    secondary: '#E9F2FC',
    secondaryForeground: '#1677C8',
    muted: '#EDF2F8',
    textSecondary: '#71839A',
    accent: '#E9F2FC',
    accentForeground: '#1677C8',
    border: '#E1EAF3',
    borderStrong: '#C9D6E2',
    input: '#E1EAF3',
    focusRing: '#2495E8',
    danger: '#E05252',
    ...SHARED_STATUS,
    chart1: '#2495E8',
    chart2: '#16A36A',
    chart3: '#E9A23B',
    chart4: '#7C5CE0',
    chart5: '#E05252',
    sidebar: '#15324B',
    sidebarForeground: '#E6F0F7',
    sidebarPrimary: '#2997E8',
    sidebarPrimaryForeground: '#FFFFFF',
    sidebarAccent: '#1E415C',
    sidebarAccentForeground: '#FFFFFF',
    sidebarBorder: '#24465F',
    sidebarRing: '#2997E8',
  },
  // The dormant production .dark map.
  darkTokens: {
    background: 'oklch(0.145 0 0)',
    text: 'oklch(0.985 0 0)',
    card: 'oklch(0.205 0 0)',
    cardForeground: 'oklch(0.985 0 0)',
    surface: 'oklch(0.205 0 0)',
    surfaceForeground: 'oklch(0.985 0 0)',
    primary: 'oklch(0.922 0 0)',
    primaryForeground: 'oklch(0.205 0 0)',
    primaryHover: 'oklch(0.85 0 0)',
    primaryActive: 'oklch(0.8 0 0)',
    primaryTint: 'oklch(0.269 0 0)',
    primaryDark: 'oklch(1 0 0)',
    secondary: 'oklch(0.269 0 0)',
    secondaryForeground: 'oklch(0.985 0 0)',
    muted: 'oklch(0.269 0 0)',
    textSecondary: 'oklch(0.708 0 0)',
    accent: 'oklch(0.269 0 0)',
    accentForeground: 'oklch(0.985 0 0)',
    border: 'oklch(1 0 0 / 10%)',
    borderStrong: 'oklch(1 0 0 / 25%)',
    input: 'oklch(1 0 0 / 15%)',
    focusRing: 'oklch(0.556 0 0)',
    danger: 'oklch(0.704 0.191 22.216)',
    success: '#16A34A',
    successForeground: '#FFFFFF',
    warning: '#E9A23B',
    warningForeground: '#1E293B',
    info: '#2495E8',
    infoForeground: '#FFFFFF',
    dangerForeground: '#FFFFFF',
    chart1: 'oklch(0.488 0.243 264.376)',
    chart2: 'oklch(0.696 0.17 162.48)',
    chart3: 'oklch(0.769 0.188 70.08)',
    chart4: 'oklch(0.627 0.265 303.9)',
    chart5: 'oklch(0.645 0.246 16.439)',
    sidebar: 'oklch(0.205 0 0)',
    sidebarForeground: 'oklch(0.985 0 0)',
    sidebarPrimary: 'oklch(0.488 0.243 264.376)',
    sidebarPrimaryForeground: 'oklch(0.985 0 0)',
    sidebarAccent: 'oklch(0.269 0 0)',
    sidebarAccentForeground: 'oklch(0.985 0 0)',
    sidebarBorder: 'oklch(1 0 0 / 10%)',
    sidebarRing: 'oklch(0.556 0 0)',
  },
};

// ── EMERALD — "Modern Green" (Tailwind emerald + slate) ────────────────────
export const EMERALD_PRESET: PalettePresetDefault = {
  id: 'emerald',
  name: 'Modern Green',
  description: 'Fresh emerald accents on a cool slate canvas.',
  kind: 'PRESET',
  tokens: {
    primary: '#10B981',
    primaryHover: '#059669',
    primaryActive: '#047857',
    primaryTint: '#ECFDF5',
    primaryDark: '#064E3B',
    secondary: '#F1F5F9',
    accent: '#D1FAE5',
    background: '#F8FAFC',
    surface: '#FFFFFF',
    card: '#FFFFFF',
    text: '#0F172A',
    textSecondary: '#64748B',
    muted: '#F1F5F9',
    border: '#E2E8F0',
    borderStrong: '#CBD5E1',
    focusRing: '#10B981',
    ...SHARED_STATUS,
  },
};

// ── ORANGE — "Warm Orange" ──────────────────────────────────────────────────
export const ORANGE_PRESET: PalettePresetDefault = {
  id: 'orange',
  name: 'Warm Orange',
  description: 'Warm orange accents on a soft cream canvas.',
  kind: 'PRESET',
  tokens: {
    primary: '#FF7A1A',
    primaryHover: '#FF9B45',
    primaryActive: '#DE6512',
    primaryTint: '#FFB7A8',
    primaryDark: '#8C430E',
    secondary: '#FFF2E8',
    accent: '#FFDEC6',
    background: '#FFF7F2',
    surface: '#FFFFFF',
    card: '#FFFFFF',
    text: '#1E293B',
    textSecondary: '#64748B',
    muted: '#FBE9DC',
    border: '#E5E7EB',
    borderStrong: '#D1D5DB',
    focusRing: '#FF7A1A',
    ...SHARED_STATUS,
  },
};

// ── PURPLE — "Elegant Purple" (Tailwind violet + slate) ────────────────────
export const PURPLE_PRESET: PalettePresetDefault = {
  id: 'purple',
  name: 'Elegant Purple',
  description: 'Deep violet accents on a soft lavender canvas.',
  kind: 'PRESET',
  tokens: {
    primary: '#7C3AED',
    primaryHover: '#6D28D9',
    primaryActive: '#5B21B6',
    primaryTint: '#F5F3FF',
    primaryDark: '#2E1065',
    secondary: '#F1F5F9',
    accent: '#EDE9FE',
    background: '#FAF9FE',
    surface: '#FFFFFF',
    card: '#FFFFFF',
    text: '#1E1B4B',
    textSecondary: '#6B7280',
    muted: '#F3F1FA',
    border: '#E9E5F4',
    borderStrong: '#D6CFEA',
    focusRing: '#7C3AED',
    ...SHARED_STATUS,
  },
};

// ── OCEAN — "Ocean Blue" (Tailwind sky + slate) ────────────────────────────
export const OCEAN_PRESET: PalettePresetDefault = {
  id: 'ocean',
  name: 'Ocean Blue',
  description: 'Bright ocean blue accents on a crisp cool canvas.',
  kind: 'PRESET',
  tokens: {
    primary: '#0EA5E9',
    primaryHover: '#0284C7',
    primaryActive: '#0369A1',
    primaryTint: '#F0F9FF',
    primaryDark: '#0C4A6E',
    secondary: '#F1F5F9',
    accent: '#E0F2FE',
    background: '#F4FAFE',
    surface: '#FFFFFF',
    card: '#FFFFFF',
    text: '#0F2B3D',
    textSecondary: '#64748B',
    muted: '#EAF2F8',
    border: '#DFECF5',
    borderStrong: '#C3D9E8',
    focusRing: '#0EA5E9',
    ...SHARED_STATUS,
  },
};

// ── NEUTRAL GRAY — "Minimal Neutral" (pure grays, no brand hue) ────────────
export const NEUTRAL_GRAY_PRESET: PalettePresetDefault = {
  id: 'neutralGray',
  name: 'Minimal Neutral',
  description: 'Quiet grayscale surfaces with near-black actions — no brand hue.',
  kind: 'PRESET',
  tokens: {
    primary: '#1F2937',
    primaryHover: '#111827',
    primaryActive: '#030712',
    primaryTint: '#F3F4F6',
    primaryDark: '#111827',
    secondary: '#F3F4F6',
    accent: '#E5E7EB',
    background: '#F9FAFB',
    surface: '#FFFFFF',
    card: '#FFFFFF',
    text: '#111827',
    textSecondary: '#6B7280',
    muted: '#F3F4F6',
    border: '#E5E7EB',
    borderStrong: '#D1D5DB',
    focusRing: '#4B5563',
    ...SHARED_STATUS,
  },
};

// ── DARK — "Professional Dark" (violet accents on a navy canvas) ───────────
// A deliberately dark palette (not the dormant `.dark` mode map): the tokens
// are simply dark values, so no theme provider is required. Status hues keep
// their families but are lifted for contrast on navy, with dark foregrounds.
export const DARK_PRESET: PalettePresetDefault = {
  id: 'dark',
  name: 'Professional Dark',
  description: 'A dark navy storefront with vivid violet accents.',
  kind: 'PRESET',
  tokens: {
    primary: '#818CF8',
    primaryHover: '#A5B4FC',
    primaryActive: '#6366F1',
    primaryTint: '#1E293B',
    primaryDark: '#E2E8F0',
    secondary: '#1E293B',
    accent: '#312E81',
    background: '#0B1220',
    surface: '#111C2E',
    card: '#111C2E',
    text: '#E6EDF7',
    textSecondary: '#94A3B8',
    muted: '#16233A',
    border: '#1E2E47',
    borderStrong: '#2C405E',
    focusRing: '#818CF8',
    success: '#34D399',
    successForeground: '#052E1B',
    warning: '#FBBF24',
    warningForeground: '#3B2600',
    danger: '#F87171',
    dangerForeground: '#3B0A0A',
    info: '#60A5FA',
    infoForeground: '#08213D',
    primaryForeground: '#0B1220',
    secondaryForeground: '#E6EDF7',
    accentForeground: '#E6EDF7',
    cardForeground: '#E6EDF7',
    surfaceForeground: '#E6EDF7',
    chart1: '#818CF8',
    chart2: '#34D399',
    chart3: '#FBBF24',
    chart4: '#C084FC',
    chart5: '#F87171',
    sidebar: '#0E1828',
    sidebarForeground: '#E6EDF7',
    sidebarPrimary: '#818CF8',
    sidebarPrimaryForeground: '#0B1220',
    sidebarAccent: '#1A2A42',
    sidebarAccentForeground: '#FFFFFF',
    sidebarBorder: '#233650',
    sidebarRing: '#818CF8',
  },
};

/** The complete built-in catalog, in selector display order. */
export const PALETTE_PRESET_DEFAULTS: readonly PalettePresetDefault[] = [
  NEUTRAL_PRESET,
  EMERALD_PRESET,
  PURPLE_PRESET,
  OCEAN_PRESET,
  ORANGE_PRESET,
  NEUTRAL_GRAY_PRESET,
  DARK_PRESET,
];

export function getPresetDefault(id: string): PalettePresetDefault | null {
  return PALETTE_PRESET_DEFAULTS.find((p) => p.id === id) ?? null;
}

// ── palette name ↔ preset id ────────────────────────────────────────────────
//
// Preset rows are seeded under their display name. Rows created by the earlier
// Part-1/2 catalog were seeded under the old names (Neutral / Emerald / Orange)
// and must keep resolving to the same preset, so a rename never orphans a row.
const PRESET_NAME_ALIASES: Record<string, PalettePresetId> = {
  'finixmart default blue': 'neutral',
  neutral: 'neutral',
  'modern green': 'emerald',
  emerald: 'emerald',
  'elegant purple': 'purple',
  purple: 'purple',
  'ocean blue': 'ocean',
  ocean: 'ocean',
  'warm orange': 'orange',
  orange: 'orange',
  'minimal neutral': 'neutralGray',
  'neutral gray': 'neutralGray',
  'professional dark': 'dark',
  dark: 'dark',
};

/** Normalizes a palette name: trimmed, lowercased, inner whitespace collapsed. */
function normalizePaletteName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Built-in preset id for a palette row name, or null for custom palettes. */
export function presetIdFromName(name: string | null | undefined): PalettePresetId | null {
  if (!name) return null;
  return PRESET_NAME_ALIASES[normalizePaletteName(name)] ?? null;
}

/** True when a row name identifies the FinixMart default palette. */
export function isDefaultPaletteName(name: string | null | undefined): boolean {
  return presetIdFromName(name) === 'neutral';
}
