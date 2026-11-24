import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isWheyStorefrontItem,
  sortBestSellersWithWheyFirst,
  sortStorefrontCatalogItems,
  type BestSellerSortableItem,
  type StorefrontSortableItem,
} from '../src/modules/storefront/storefront.sorting.js';

void test('isWheyStorefrontItem matches Whey by product name or category and excludes non-Whey items', () => {
  assert.equal(
    isWheyStorefrontItem({
      name: '100% Pure Whey 900g',
      categories: [],
    }),
    true,
  );

  assert.equal(
    isWheyStorefrontItem({
      name: 'IsoWhey Protein Baunilha',
      categories: [],
    }),
    true,
  );

  assert.equal(
    isWheyStorefrontItem({
      name: 'Proteína Concentrada 900g',
      categories: [{ name: 'Whey Protein', slug: 'whey-protein' }],
    }),
    true,
  );

  assert.equal(
    isWheyStorefrontItem({
      name: 'Creatina Monohidratada 300g',
      categories: [{ name: 'Creatinas', slug: 'creatinas' }],
    }),
    false,
  );
});

void test('sortStorefrontCatalogItems places available Whey first ahead of newer non-Whey items', () => {
  const items: StorefrontSortableItem[] = [
    {
      type: 'product',
      id: 'creatina-new',
      name: 'Creatina 300g',
      available: true,
      createdAt: '2026-11-24T12:00:00.000Z',
      categories: [{ name: 'Creatina', slug: 'creatina' }],
    },
    {
      type: 'product',
      id: 'whey-old',
      name: 'Whey Concentrado 900g',
      available: true,
      createdAt: '2026-11-01T10:00:00.000Z',
      categories: [{ name: 'Whey Protein', slug: 'whey-protein' }],
    },
    {
      type: 'product',
      id: 'whey-out',
      name: 'Whey Isolado 900g',
      available: false,
      createdAt: '2026-11-23T12:00:00.000Z',
      categories: [],
    },
    {
      type: 'kit',
      id: 'kit-whey-new',
      name: 'Combo Whey + Creatina',
      available: true,
      createdAt: '2026-11-20T12:00:00.000Z',
      categories: [],
    },
    {
      type: 'product',
      id: 'pretreino-out',
      name: 'Pré-treino Haze',
      available: false,
      createdAt: '2026-11-24T12:00:00.000Z',
      categories: [],
    },
  ];

  const sorted = sortStorefrontCatalogItems(items);

  assert.deepEqual(
    sorted.map((item) => item.id),
    ['kit-whey-new', 'whey-old', 'whey-out', 'creatina-new', 'pretreino-out'],
  );
});

void test('sortBestSellersWithWheyFirst puts the top-selling available Whey at index 0', () => {
  const items: BestSellerSortableItem[] = [
    {
      type: 'product',
      id: 'creatina-top',
      name: 'Creatina Monohidratada 300g',
      available: true,
      soldQuantity: 50,
      createdAt: '2026-11-20T10:00:00.000Z',
      categories: [{ name: 'Creatina', slug: 'creatina' }],
    },
    {
      type: 'product',
      id: 'whey-2',
      name: '100% Pure Whey 900g',
      available: true,
      soldQuantity: 12,
      createdAt: '2026-11-10T10:00:00.000Z',
      categories: [{ name: 'Whey Protein', slug: 'whey-protein' }],
    },
    {
      type: 'product',
      id: 'pretreino',
      name: 'Pré-treino Évora',
      available: true,
      soldQuantity: 30,
      createdAt: '2026-11-15T10:00:00.000Z',
      categories: [{ name: 'Pré-treino', slug: 'pre-treino' }],
    },
    {
      type: 'product',
      id: 'whey-3',
      name: 'Whey Zero Lactose',
      available: true,
      soldQuantity: 5,
      createdAt: '2026-11-12T10:00:00.000Z',
      categories: [],
    },
  ];

  const sorted = sortBestSellersWithWheyFirst(items);

  assert.deepEqual(
    sorted.map((item) => item.id),
    ['whey-2', 'creatina-top', 'pretreino', 'whey-3'],
  );
});

void test('sortBestSellersWithWheyFirst keeps sales order intact when no Whey exists', () => {
  const items: BestSellerSortableItem[] = [
    {
      type: 'product',
      id: 'glutamina',
      name: 'Glutamina 300g',
      available: true,
      soldQuantity: 8,
      createdAt: '2026-11-10T10:00:00.000Z',
      categories: [],
    },
    {
      type: 'product',
      id: 'creatina',
      name: 'Creatina 300g',
      available: true,
      soldQuantity: 25,
      createdAt: '2026-11-10T10:00:00.000Z',
      categories: [],
    },
  ];

  const sorted = sortBestSellersWithWheyFirst(items);

  assert.deepEqual(
    sorted.map((item) => item.id),
    ['creatina', 'glutamina'],
  );
});
