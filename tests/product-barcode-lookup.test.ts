import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Prisma } from '@prisma/client';
import {
  barcodeLookupBodySchema,
  extractNutritionFocusedExcerpt,
  inferSimplesNacionalFiscal,
  normalizeOpenFoodFactsProduct,
  sanitizeNutritionFactsPayload,
} from '../src/modules/catalog/products/product-barcode-lookup.service.js';
import {
  parseBingHtmlResults,
  parseDuckDuckGoHtmlResults,
} from '../src/shared/services/web-search.service.js';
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

test('sanitizeNutritionFactsPayload rejeita tabela de 100g em porção de 30g, remove ≈, infere unidades e corrige rendimento', () => {
  const rejected = sanitizeNutritionFactsPayload({
    servingSize: 'Porção de 30 g',
    servingsPerContainer: '12',
    sizeLabel: '900g',
    name: 'Whey Protein 900g',
    nutritionFacts: [
      { nutrient: 'Valor energético', amount: '390 kcal', dailyValuePercent: 20 },
      { nutrient: 'Proteínas', amount: '78 g', dailyValuePercent: 104 },
      { nutrient: 'Carboidratos', amount: '12 g', dailyValuePercent: 4 },
    ],
  });
  assert.equal(rejected.nutritionFacts, null);
  assert.equal(rejected.servingSize, '30 g');
  assert.equal(rejected.servingsPerContainer, '30');

  const cleaned = sanitizeNutritionFactsPayload({
    servingSize: '40g',
    servingsPerContainer: null,
    sizeLabel: '900g',
    nutritionFacts: [
      { nutrient: 'Valor energético', amount: '≈ 155', dailyValuePercent: null },
      { nutrient: 'Proteínas', amount: '≈ 20g', dailyValuePercent: null },
      { nutrient: 'Creatina', amount: '3.000', dailyValuePercent: null },
    ],
  });
  assert.equal(cleaned.servingsPerContainer, '23');
  assert.deepEqual(cleaned.nutritionFacts, [
    { nutrient: 'Valor energético', amount: '155 kcal', dailyValuePercent: null },
    { nutrient: 'Proteínas', amount: '20g', dailyValuePercent: null },
    { nutrient: 'Creatina', amount: '3.000 g', dailyValuePercent: null },
  ]);
});

test('normalizeOpenFoodFactsProduct escala valores _100g para serving_size quando _serving não existe', () => {
  const result = normalizeOpenFoodFactsProduct('7891234567895', {
    product_name: 'Whey Teste',
    brands: 'Havoc',
    serving_size: '30g',
    nutriments: {
      'energy-kcal_100g': 400,
      proteins_100g: 80,
      carbohydrates_100g: 10,
      fat_100g: 5,
    },
  });
  assert.equal(result.labelFacts.servingSize, '30g');
  const proteins = result.labelFacts.nutritionFacts?.find((r) => r.nutrient === 'Proteínas');
  assert.equal(proteins?.amount, '24 g');
  const kcal = result.labelFacts.nutritionFacts?.find((r) => r.nutrient === 'Valor energético');
  assert.equal(kcal?.amount, '120 kcal');
});

test('parseDuckDuckGoHtmlResults e parseBingHtmlResults extraem links e títulos sem Serper', () => {
  const ddgHtml = `
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fintegralmedica.com.br%2Fprotein-crisp">Protein Crisp Ovomaltine</a>
      <a class="result__snippet">Barra proteica 45g Integralmédica</a>
    </div>
  `;
  const ddg = parseDuckDuckGoHtmlResults(ddgHtml, 5);
  assert.equal(ddg.length, 1);
  assert.equal(ddg[0]?.link, 'https://integralmedica.com.br/protein-crisp');

  const bingHtml = `
    <li class="b_algo">
      <h2><a href="https://www.darkness.com.br/carnibol">Carnibol 900g Darkness</a></h2>
      <div class="b_caption"><p>Proteína isolada da carne sem lactose.</p></div>
    </li>
  `;
  const bing = parseBingHtmlResults(bingHtml, 5);
  assert.equal(bing.length, 1);
  assert.equal(bing[0]?.link, 'https://www.darkness.com.br/carnibol');
});
