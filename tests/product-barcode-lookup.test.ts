import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Prisma } from '@prisma/client';
import {
  barcodeLookupBodySchema,
  extractNutritionFocusedExcerpt,
  inferSimplesNacionalFiscal,
  normalizeOpenFoodFactsProduct,
} from '../src/modules/catalog/products/product-barcode-lookup.service.js';
import { calculateStorefrontShippingCost } from '../src/modules/storefront/storefront-checkout.service.js';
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

test('calculateStorefrontShippingCost aplica integralmente o valor da regra de entrega regional', () => {
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(300), new Prisma.Decimal(10))),
    10,
  );
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(350), new Prisma.Decimal(15))),
    15,
  );
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(120), new Prisma.Decimal(8))),
    8,
  );
  assert.equal(
    Number(calculateStorefrontShippingCost(new Prisma.Decimal(450), new Prisma.Decimal(45))),
    45,
  );
});

test('inferSimplesNacionalFiscal preenche impostos Simples Nacional ME de acordo com o produto/CNAE', () => {
  const whey = inferSimplesNacionalFiscal({ name: '100% Pure Whey 900g' });
  assert.equal(whey.ncm, '21069030');
  assert.equal(whey.cfop, '5102');
  assert.equal(whey.csosn, '102');
  assert.equal(whey.pisCst, '49');
  assert.equal(whey.cofinsCst, '49');
  assert.equal(whey.origin, 0);
  assert.equal(whey.taxableUnit, 'UN');

  const bebida = inferSimplesNacionalFiscal({ name: 'Bebida Energética 473ml' });
  assert.equal(bebida.ncm, '22029900');

  const shaker = inferSimplesNacionalFiscal({ name: 'Coqueteleira Havoc 600ml' });
  assert.equal(shaker.ncm, '39241000');

  const shirt = inferSimplesNacionalFiscal({ name: 'Camiseta Oversized Dry Fit' });
  assert.equal(shirt.ncm, '61091000');

  const custom = inferSimplesNacionalFiscal({
    name: 'Produto Teste',
    suggestedNcm: '1806.32.10',
    suggestedCest: '17.001.00',
  });
  assert.equal(custom.ncm, '18063210');
  assert.equal(custom.cest, '1700100');
});

test('extractNutritionFocusedExcerpt limita o texto enviado à IA a no máximo 2.500 caracteres mantendo tabela e modo de uso', () => {
  const filler = 'texto generico de navegacao '.repeat(200);
  const longHtmlText =
    `${filler} Tabela Nutricional Porção 30g Proteínas 21g Carboidratos 4g ` +
    `${filler} Modo de uso Misturar 1 scoop em 200ml de água ${filler}`;
  const excerpt = extractNutritionFocusedExcerpt(longHtmlText);
  assert.ok(excerpt.length <= 2_500);
  assert.match(excerpt, /Tabela Nutricional/);
  assert.match(excerpt, /Modo de uso/);
});
