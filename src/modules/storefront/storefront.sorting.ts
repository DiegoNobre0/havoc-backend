export interface StorefrontSortableCategory {
  name: string;
  slug?: string;
}

export interface StorefrontSortableItem {
  type: 'product' | 'kit';
  id: string;
  name: string;
  available: boolean;
  createdAt: string;
  categories: readonly StorefrontSortableCategory[];
}

export interface BestSellerSortableItem extends StorefrontSortableItem {
  soldQuantity: number;
}

function normalizeStorefrontText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function isWheyStorefrontItem(
  item: Pick<StorefrontSortableItem, 'name' | 'categories'>,
): boolean {
  if (normalizeStorefrontText(item.name).includes('whey')) {
    return true;
  }

  return item.categories.some(
    (category) =>
      normalizeStorefrontText(category.name).includes('whey') ||
      (category.slug ? normalizeStorefrontText(category.slug).includes('whey') : false),
  );
}

export function sortStorefrontCatalogItems<T extends StorefrontSortableItem>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const wheyDiff = Number(isWheyStorefrontItem(b)) - Number(isWheyStorefrontItem(a));
    if (wheyDiff !== 0) return wheyDiff;

    const availableDiff = Number(b.available) - Number(a.available);
    if (availableDiff !== 0) return availableDiff;

    return (
      b.createdAt.localeCompare(a.createdAt) ||
      b.id.localeCompare(a.id) ||
      b.type.localeCompare(a.type)
    );
  });
}

export function sortBestSellersWithWheyFirst<T extends BestSellerSortableItem>(
  items: readonly T[],
): T[] {
  const sorted = [...items].sort(
    (a, b) =>
      Number(b.available) - Number(a.available) ||
      b.soldQuantity - a.soldQuantity ||
      b.createdAt.localeCompare(a.createdAt) ||
      b.id.localeCompare(a.id),
  );

  let featuredWheyIndex = sorted.findIndex((item) => isWheyStorefrontItem(item) && item.available);
  if (featuredWheyIndex === -1) {
    featuredWheyIndex = sorted.findIndex((item) => isWheyStorefrontItem(item));
  }

  if (featuredWheyIndex > 0) {
    const [featuredWhey] = sorted.splice(featuredWheyIndex, 1);
    if (featuredWhey) {
      sorted.unshift(featuredWhey);
    }
  }

  return sorted;
}
