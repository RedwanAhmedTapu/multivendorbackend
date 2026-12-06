// src/services/storefront-nav-suggestions.service.ts
//
// Read-only header-navigation suggestions for the storefront theme editor.
// Suggests links from LIVE data; it never writes and never decides what the
// published navigation is (the admin still picks).
//
// Counts only consider ACTIVE, non-deleted products — the same visibility the
// storefront uses — so a suggested category/brand cannot lead to an empty
// listing. Category counts include the category's whole subtree. Offer links
// are deliberately absent: the storefront has no public offers route yet.
import { prisma } from '../config/prisma.ts';

export type NavSuggestionKind = 'category' | 'brand' | 'page';

export interface NavSuggestion {
  /** Stable suggestion key, e.g. `cat:<id>` — the editor derives item ids from it. */
  id: string;
  kind: NavSuggestionKind;
  label: string;
  href: string;
  /** Active product count; null for static pages without a listing of their own. */
  productCount: number | null;
  /** Secondary line for the picker (parent category, count hint, …). */
  meta: string | null;
}

export interface NavSuggestionsResult {
  categories: NavSuggestion[];
  brands: NavSuggestion[];
  pages: NavSuggestion[];
  totals: { activeProducts: number; categories: number; brands: number };
  generatedAt: string;
  notes: string[];
}

const MAX_CATEGORIES = 60;
const MAX_BRANDS = 24;

const VISIBLE_PRODUCT_WHERE = { isDeleted: false, approvalStatus: 'ACTIVE' } as const;

const STATIC_PAGES: { id: string; label: string; href: string }[] = [
  { id: 'page-home', label: 'Home', href: '/' },
  { id: 'page-all-products', label: 'All Products', href: '/products' },
  { id: 'page-about', label: 'About Us', href: '/about' },
  { id: 'page-help', label: 'Help Center', href: '/help-center' },
  { id: 'page-track', label: 'Track Order', href: '/track' },
  { id: 'page-terms', label: 'Terms & Conditions', href: '/terms-condition' },
];

/** `/products?brands=` takes comma-separated brand NAMES (FilterSidebar contract). */
function brandHref(name: string) {
  return `/products?brands=${encodeURIComponent(name)}`;
}

interface CategoryRow {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
}

/** Own count + every descendant's count, so parent categories stay usable. */
function subtreeCounts(categories: CategoryRow[], own: Map<string, number>) {
  const children = new Map<string, CategoryRow[]>();
  for (const cat of categories) {
    if (!cat.parentId) continue;
    const list = children.get(cat.parentId);
    if (list) list.push(cat);
    else children.set(cat.parentId, [cat]);
  }
  const memo = new Map<string, number>();
  const total = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let sum = own.get(id) ?? 0;
    for (const child of children.get(id) ?? []) sum += total(child.id);
    memo.set(id, sum);
    return sum;
  };
  return { total, byId: new Map(categories.map((c) => [c.id, c])) };
}

export async function buildNavSuggestions(): Promise<NavSuggestionsResult> {
  const now = new Date();

  const [categoryCounts, brandCounts, categories, brands] = await Promise.all([
    prisma.product.groupBy({ by: ['categoryId'], where: VISIBLE_PRODUCT_WHERE, _count: { _all: true } }),
    prisma.product.groupBy({
      by: ['brandId'],
      where: { ...VISIBLE_PRODUCT_WHERE, brandId: { not: null } },
      _count: { _all: true },
    }),
    prisma.category.findMany({
      select: { id: true, name: true, slug: true, parentId: true },
      orderBy: { name: 'asc' },
    }),
    prisma.brand.findMany({
      where: { status: 'APPROVED' },
      select: { id: true, name: true },
      take: 500,
      orderBy: { name: 'asc' },
    }),
  ]);

  const ownCounts = new Map<string, number>();
  for (const row of categoryCounts) ownCounts.set(row.categoryId, row._count._all);
  const { total, byId } = subtreeCounts(categories, ownCounts);

  const categorySuggestions = categories
    .map((cat) => {
      const productCount = total(cat.id);
      return {
        id: `cat:${cat.id}`,
        kind: 'category' as const,
        label: cat.name,
        href: `/category/${cat.slug}`,
        productCount,
        meta: cat.parentId ? (byId.get(cat.parentId)?.name ?? null) : 'Top level',
      };
    })
    .filter((s) => (s.productCount ?? 0) > 0)
    .sort((a, b) => b.productCount - a.productCount || a.label.localeCompare(b.label))
    .slice(0, MAX_CATEGORIES);

  // Brand rows are per vendor (unique(vendorId, name)) — merge by name so the
  // suggestion points at the real `/products?brands=<name>` filter.
  const brandByName = new Map<string, { ids: string[]; count: number }>();
  for (const row of brandCounts) {
    const brandId = row.brandId;
    if (!brandId) continue;
    const brand = brands.find((b) => b.id === brandId);
    if (!brand) continue;
    const entry = brandByName.get(brand.name);
    if (entry) {
      entry.ids.push(brandId);
      entry.count += row._count._all;
    } else {
      brandByName.set(brand.name, { ids: [brandId], count: row._count._all });
    }
  }
  const brandSuggestions = [...brandByName.entries()]
    .filter(([, v]) => v.count > 0)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, MAX_BRANDS)
    .map(([name, v]) => ({
      id: `brand:${v.ids[0]}`,
      kind: 'brand' as const,
      label: name,
      href: brandHref(name),
      productCount: v.count,
      meta: null,
    }));

  const activeProducts = [...ownCounts.values()].reduce((a, b) => a + b, 0);
  const pageSuggestions: NavSuggestion[] = STATIC_PAGES.map((page) => ({
    id: page.id,
    kind: 'page',
    label: page.label,
    href: page.href,
    productCount: page.href === '/products' ? activeProducts : null,
    meta: null,
  }));

  return {
    categories: categorySuggestions,
    brands: brandSuggestions,
    pages: pageSuggestions,
    totals: {
      activeProducts,
      categories: categorySuggestions.length,
      brands: brandSuggestions.length,
    },
    generatedAt: now.toISOString(),
    notes: [
      'Counts include only ACTIVE, non-deleted products; a category count includes its subcategories.',
      'Categories with no active products are hidden.',
      'Offer links are not suggested: the storefront has no public offers page yet.',
    ],
  };
}
