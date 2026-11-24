import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Prisma } from '@prisma/client';
import {
  barcodeLookupBodySchema,
  normalizeOpenFoodFactsProduct,
} from '../src/modules/catalog/products/product-barcode-lookup.service.js';
import {
  calculateStorefrontShippingCost,
  FREE_SHIPPING_MAX_REGION_COST,
  FREE_SHIPPING_THRESHOLD,
} from '../src/modules/storefront/storefront-checkout.service.js';
import { redis } from '../src/shared/redis/redis.js';

after(async () => {
  if (redis.status === 'ready' || redis.status === 'connect') {
    await redis.quit().catch(() => redis.disconnect());
  } else {
    redis.disconnect();
  }
});

test('barcodeLookupBodySchema valida GTIN válido e rejeita códigos inválidos', () => {
  const valid = barcodeLookupBodySchema.parse({ code: ' 7891234567895 ' });
  assert.equal(valid.code, '7891234567895');

  assert.throws(() => barcodeLookupBodySchema.parse({ code: '123456' }));
  assert.throws(() => barcodeLookupBodySchema.parse({ code: '7891234567890' }));
});

test('normalizeOpenFoodFactsProduct extrai marca, tamanho, sabor, foto e tabela nutricional', () => {
  const result = normalizeOpenFoodFactsProduct('7898949641016', {
    product_name_pt: '100% Pure Whey Chocolate 900g',
    brands: 'Probiótica, Supley',
    quantity: '900g',
    serving_size: '30g',
    ingredients_text_pt: 'Proteína concentrada do soro do leite, cacau em pó, aromatizantes.',
    allergens_from_ingredients: 'CONTÉM DERIVADOS DE LEITE E SOJA.',
    image_front_url: 'https://images.openfoodfacts.org/images/products/789/whey.jpg',
    nutriments: {
      'energy-kcal_serving': 120,
      proteins_serving: 21,
      carbohydrates_serving: 4.5,
      fat_serving: 2,
      sodium_serving: 0.08,
    },
  });

  assert.equal(result.found, true);
  assert.equal(result.source, 'OPEN_FOOD_FACTS');
  assert.equal(result.confidence, 'HIGH');
  assert.equal(result.product.name, '100% Pure Whey Chocolate 900g');
  assert.equal(result.product.brand, 'Probiótica');
  assert.equal(result.product.sizeLabel, '900g');
  assert.equal(result.product.flavor, 'Chocolate');
  assert.equal(
    result.product.imageUrl,
    'https://images.openfoodfacts.org/images/products/789/whey.jpg',
  );
  assert.equal(result.labelFacts.servingSize, '30g');
  assert.equal(result.labelFacts.nutritionFacts?.length, 5);
  assert.deepEqual(result.labelFacts.nutritionFacts?.[1], {
    nutrient: 'Proteínas',
    amount: '21 g',
    dailyValuePercent: null,
  });
});

test('normalizeOpenFoodFactsProduct retorna NOT_FOUND quando não há dados úteis', () => {
  const result = normalizeOpenFoodFactsProduct('7898949641016', {});
  assert.equal(result.found, false);
  assert.equal(result.source, 'NOT_FOUND');
  assert.equal(result.labelFacts.nutritionFacts, null);
});

test('calculateStorefrontShippingCost libera frete grátis acima de R$ 300 apenas para regiões até R$ 15 (Camaçari Sede)', () => {
  assert.equal(Number(FREE_SHIPPING_THRESHOLD), 300);
  assert.equal(Number(FREE_SHIPPING_MAX_REGION_COST), 15);

  // Camaçari Sede (frete R$ 10 ou R$ 15) com subtotal >= R$ 300 -> Frete Grátis (R$ 0)
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(300), new Prisma.Decimal(10))),
    0,
  );
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(350), new Prisma.Decimal(15))),
    0,
  );

  // Abaixo de R$ 300 -> cobra o frete normal da região
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(299.99), new Prisma.Decimal(12))),
    12,
  );

  // Região fora da Sede (ex.: Orla / frete > R$ 15, como R$ 20) -> mantém o frete mesmo acima de R$ 300
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(450), new Prisma.Decimal(20))),
    20,
  );
});
