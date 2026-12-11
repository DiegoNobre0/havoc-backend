import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatImportedProductNameAndPackaging,
  isClippHtmlBuffer,
  parseClippHtmlExport,
  parseClippInventoryText,
} from '../src/modules/catalog/products/product-import.parser.js';
import {
  buildExistingProductImportUpdateData,
  canonicalizeBrand,
  ensureBrandInProductName,
  extractSizeAndFlavorFromName,
  isNonSupplementItem,
  normalizeProteinCategories,
  productImportFamilyKey,
} from '../src/modules/catalog/products/product-import.utils.js';

const header =
  'Código   Descrição Quantidade Unitário Qtd x Preço Qtd x Custo Qtd x C. Médio';

test('parses CLIPP price, stock and unit cost without AI', () => {
  const parsed = parseClippInventoryText(`${header}
547 whey noble vinix velvet supreme 12,00 140,00 1.680,00 1.080,00 0,00
516 GOLD WHEY CHOCOLATE ADAPTOGEN 900G 2,00 220,00 440,00 286,00 0,00
489 PROTEIN CRUSH VITAMIINA DE FRUTAS 900G UNDER 4,00 130,00 520,00 336,00 0,00
488 PROTEIN CRUSH ALPINE MILK 900G UNDER 0,00 130,00 0,00 0,00 0,00
552 PIPOCA PROTEICA UEVO CARAMELO C FLOR DE SAL 75GR 20,00 20,00 400,00 180,00 0,00
Relatório gerado em 31/07/2026`);

  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(
    parsed.items.map(({ sku, stock, price, cost }) => ({ sku, stock, price, cost })),
    [
      { sku: '547', stock: 12, price: 140, cost: 90 },
      { sku: '516', stock: 2, price: 220, cost: 143 },
      { sku: '489', stock: 4, price: 130, cost: 84 },
      { sku: '488', stock: 0, price: 130, cost: undefined },
      { sku: '552', stock: 20, price: 20, cost: 9 },
    ],
  );
});

test('reconstructs wrapped CLIPP rows and displaced description fragments', () => {
  const parsed = parseClippInventoryText(`${header}
430 WHEY PROTEIN CONCENTRADO SABOR CARAMELO SALGADO 2,00
POTE 900G 250,00
dux 500,00 340,00 0,00
550 CREATINE Sem Sabor Refil Stand Up Pouch 500g Black Skull Caveira
4,00Preta 120,00 480,00 220,00 0,00
411 DIABO VERDE CREATINA 100 PURA SABOR NEUTRO 300G FTW0,00 89,90 0,00 0,00 0,00
Relatório gerado em 31/07/2026`);

  assert.deepEqual(parsed.errors, []);
  assert.match(parsed.items[0]!.name, /POTE 900G dux/);
  assert.deepEqual(
    parsed.items.map(({ sku, stock, price, cost }) => ({ sku, stock, price, cost })),
    [
      { sku: '430', stock: 2, price: 250, cost: 170 },
      { sku: '550', stock: 4, price: 120, cost: 55 },
      { sku: '411', stock: 0, price: 89.9, cost: undefined },
    ],
  );
  assert.match(parsed.items[1]!.name, /Caveira Preta/);
});

test('rejects a shifted row when quantity times unit price does not match the total', () => {
  const parsed = parseClippInventoryText(`${header}
547 whey noble vinix chocolate 21,00 14,00 1.680,00 1.080,00 0,00
Relatório gerado em 31/07/2026`);

  assert.equal(parsed.items.length, 0);
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0]!.reason, /Qtd x Preço inconsistente/);
});

test('ignores report totals appended to the final product row', () => {
  const parsed = parseClippInventoryText(`${header}
447 Whey Protein Isolado Coco 900g DUX 0,00 350,00 0,00 0,00 0,00 261.010,60 134.099,99 0,00 Totais: 2.742,00`);

  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.items[0], {
    sku: '447',
    name: 'Whey Protein Isolado Coco 900g DUX',
    stock: 0,
    price: 350,
    quantityPrice: 0,
    quantityCost: 0,
  });
});

test('groups flavors of the same product family for researched categorization', () => {
  assert.equal(
    productImportFamilyKey('GOLD WHEY COOKIES E CREAM ADAPTOGEN 900G'),
    productImportFamilyKey('GOLD WHEY CHOCOLATE ADAPTOGEN 900G'),
  );
  assert.equal(
    productImportFamilyKey('PROTEIN CRUSH ALPINE MILK 900G UNDER'),
    productImportFamilyKey('PROTEIN CRUSH VITAMIINA DE FRUTAS 900G UNDER'),
  );
});

test('extracts valid EAN/GTIN barcode from CLIPP row and formats REFIL / SACHE / POTE packaging', () => {
  const parsed = parseClippInventoryText(`${header}
601 7891234567895 WHEY 100% 900G PACOTE MAX TITANIUM 3,00 150,00 450,00 300,00 0,00
Relatório gerado em 31/07/2026`);

  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.items[0]?.barcode, '7891234567895');
  assert.equal(parsed.items[0]?.name, 'WHEY 100% 900G PACOTE MAX TITANIUM');

  assert.deepEqual(
    formatImportedProductNameAndPackaging('WHEY 100% 900G', { packaging: 'REFIL' }),
    { name: 'WHEY 100% 900G REFIL', packaging: 'REFIL' },
  );
  assert.deepEqual(
    formatImportedProductNameAndPackaging('CREATINA 5G DOSE UNICA', { packaging: null }),
    { name: 'CREATINA 5G DOSE UNICA SACHÊ', packaging: 'SACHE' },
  );
  assert.deepEqual(
    formatImportedProductNameAndPackaging('GOLD WHEY POTE 900G', { packaging: 'POTE' }),
    { name: 'GOLD WHEY POTE 900G', packaging: 'POTE' },
  );
  assert.deepEqual(
    formatImportedProductNameAndPackaging('GOLD WHEY 900G', { packaging: 'POTE' }),
    { name: 'GOLD WHEY 900G POTE', packaging: 'POTE' },
  );
  assert.deepEqual(
    formatImportedProductNameAndPackaging('HIPERCALORICO MORANGO POUCH 3KG', { packaging: null }),
    { name: 'HIPERCALORICO MORANGO POUCH 3KG REFIL', packaging: 'REFIL' },
  );
});

test('parses CLIPP HTML export with unclosed tr rows, barcode, group and Simples Nacional fiscal', () => {
  const sampleHtml = `<html><head><title>Estoque</title></head><body><table>
    <tr><th>Código</th><th>Descrição</th><th>Grupo</th><th>Und.</th><th>Preço</th><th>»Qtd. Estoque</th><th>Custo</th><th>Código de Barras</th><th>CSOSN</th><th>CST COFINS</th><th>CST PIS</th><th>CEST</th><th>Status</th><th>NCM</th><th>CFOP ECF/CFe</th>
    <tr><td>7</td><td>BLUTER WHEY 100 CHOCOLATE 900G</td><td>WHEY PROTEIN CONCENTRADO</td><td>UN</td><td>120,00</td><td>2,00</td><td>59,80</td><td>7898744162220</td><td>500</td><td>99</td><td>99</td><td></td><td>A</td><td>21069030</td><td>5405</td>
    <tr><td>31</td><td>WHEY 100 HD COOKIES 900G SACHÊ</td><td>WHEY PROTEIN CONCENTRADO</td><td>UN</td><td>135,00</td><td>0,00</td><td>70,00</td><td>7898708733596</td><td>500</td><td>99</td><td>99</td><td>1709900</td><td>A</td><td>21069030</td><td>5405</td>
    <tr><td>99</td><td>CREATINA PO 300G</td><td>CREATINA</td><td>UN</td><td>89,90</td><td>5,00</td><td>40,00</td><td></td><td>400</td><td>49</td><td>49</td><td></td><td>A</td><td>21069030</td><td>5102</td>
    <tr><td></td><td></td><td></td><td></td><td>0,00</td><td>0,00</td><td>0,00</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td>
  </table></body></html>`;

  const buf = Buffer.from(sampleHtml, 'latin1');
  assert.equal(isClippHtmlBuffer(buf), true);
  assert.equal(isClippHtmlBuffer(Buffer.from('%PDF-1.7')), false);

  const parsed = parseClippHtmlExport(buf);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.items.length, 3);

  // Sem CEST válido no arquivo -> CSOSN 500 normalizado para 102 / CFOP 5102 (pronto p/ NFC-e)
  assert.deepEqual(parsed.items[0]?.fiscal, {
    ncm: '21069030',
    cest: null,
    cfop: '5102',
    csosn: '102',
    pisCst: '99',
    cofinsCst: '99',
    origin: 0,
    taxableUnit: 'UN',
  });
  assert.equal(parsed.items[0]?.barcode, '7898744162220');
  assert.equal(parsed.items[0]?.categoryGroup, 'Whey Protein Concentrado');

  // Com CEST válido -> mantém CSOSN 500 / CFOP 5405
  assert.equal(parsed.items[1]?.fiscal?.csosn, '500');
  assert.equal(parsed.items[1]?.fiscal?.cfop, '5405');
  assert.equal(parsed.items[1]?.fiscal?.cest, '1709900');

  // CSOSN 400 preservado
  assert.equal(parsed.items[2]?.fiscal?.csosn, '400');
  assert.equal(parsed.items[2]?.fiscal?.cfop, '5102');
});

test('inserts missing brand before trailing packaging and deduplicates SACHÊ SACHÊ', () => {
  assert.deepEqual(ensureBrandInProductName('ALBUMINA 1KG NATURAL REFIL', 'Naturovos'), {
    name: 'ALBUMINA 1KG NATURAL NATUROVOS REFIL',
    brand: 'Naturovos',
  });
  assert.deepEqual(
    ensureBrandInProductName('WHEY 100 HD COOKIES and CREAM 900G SACHÊ SACHÊ', 'Black Skull'),
    {
      name: 'WHEY 100 HD COOKIES and CREAM 900G BLACK SKULL SACHÊ',
      brand: 'Black Skull',
    },
  );
  assert.deepEqual(
    ensureBrandInProductName('3WHEY FORT 900G COOKIES E CREAM VITAFOR POTE', 'Vitafor'),
    {
      name: '3WHEY FORT 900G COOKIES E CREAM VITAFOR POTE',
      brand: 'Vitafor',
    },
  );
  assert.deepEqual(
    ensureBrandInProductName('100% WHEY INTEGRALMEDICA POTE', 'Integralmédica'),
    {
      name: '100% WHEY INTEGRALMEDICA POTE',
      brand: 'Integralmédica',
    },
  );
});

test('extractSizeAndFlavorFromName extracts Portuguese size labels and supplement flavors', () => {
  assert.deepEqual(extractSizeAndFlavorFromName('Multivitamínico 90 Cápsulas DUX'), {
    sizeLabel: '90 Cápsulas',
    flavor: null,
  });
  assert.deepEqual(extractSizeAndFlavorFromName('ALBUMINA 1KG NATURAL NATUROVOS REFIL'), {
    sizeLabel: '1kg',
    flavor: 'Natural',
  });
  assert.deepEqual(extractSizeAndFlavorFromName('GOLD WHEY COOKIES E CREAM ADAPTOGEN 900GR'), {
    sizeLabel: '900g',
    flavor: 'Cookies & Cream',
  });
});

test('canonicalizeBrand rejects literal null/undefined placeholders without injecting NULL into names', () => {
  assert.equal(canonicalizeBrand('null'), null);
  assert.equal(canonicalizeBrand('UNDEFINED'), null);
  assert.deepEqual(ensureBrandInProductName('WHEY BEST GOURMET 900G POTE', 'null'), {
    name: 'WHEY BEST GOURMET 900G POTE',
    brand: null,
  });
});

test('isNonSupplementItem detects apparel, footwear, bags and gym gear while excluding Bone Crusher', () => {
  assert.equal(isNonSupplementItem('bermuda treino'), true);
  assert.equal(isNonSupplementItem('calça de treino'), true);
  assert.equal(isNonSupplementItem('SACOLA FIBER PRETA'), true);
  assert.equal(isNonSupplementItem('MINI PALMA PRETO G HIDROLIGHT'), true);
  assert.equal(isNonSupplementItem('TÊNIS FIBER FLY BLACK WHITE RECOVERY VERSÃO 3 39'), true);
  assert.equal(isNonSupplementItem('BONE HAVOC'), true);
  assert.equal(isNonSupplementItem('BONE CRUSHER 300G BLACK SKULL'), false);
  assert.equal(isNonSupplementItem('100% WHEY 900G'), false);
});

test('formatImportedProductNameAndPackaging never appends POTE or SACHÊ to apparel, capsules or 900g wheys', () => {
  assert.deepEqual(
    formatImportedProductNameAndPackaging('bermuda treino', {
      packaging: 'POTE',
      description: 'Bermuda para treino em pote.',
    }),
    { name: 'bermuda treino', packaging: null },
  );

  assert.deepEqual(
    formatImportedProductNameAndPackaging('SACOLA FIBER PRETA', {
      packaging: 'POTE',
      description: 'Suplemento em pó',
    }),
    { name: 'SACOLA FIBER PRETA', packaging: null },
  );

  assert.deepEqual(
    formatImportedProductNameAndPackaging('OMEGA 3 60 CAPS', {
      packaging: 'SACHE',
      description: 'Consumir em uma única dose diária.',
    }),
    { name: 'OMEGA 3 60 CAPS', packaging: null },
  );

  assert.deepEqual(
    formatImportedProductNameAndPackaging('ISO HYDRO WHEY CRUSH 900G CHOCOBEAR', {
      packaging: 'SACHE',
      description: 'Dose única diária de proteína.',
    }),
    { name: 'ISO HYDRO WHEY CRUSH 900G CHOCOBEAR POTE', packaging: 'POTE' },
  );
});

test('ensureBrandInProductName avoids duplicating short/abbreviated brand tokens', () => {
  assert.deepEqual(ensureBrandInProductName('100 WHEY CHOCOLATE MAX', 'Max Titanium'), {
    name: '100 WHEY CHOCOLATE MAX',
    brand: 'Max Titanium',
  });
  assert.deepEqual(ensureBrandInProductName('100 WHEY MAX MAX TITANIUM', 'Max Titanium'), {
    name: '100 WHEY MAX TITANIUM',
    brand: 'Max Titanium',
  });
  assert.deepEqual(ensureBrandInProductName('CREATINE 500g MAXTITANIUM MAX TITANIUM', 'Max Titanium'), {
    name: 'CREATINE 500g MAX TITANIUM',
    brand: 'Max Titanium',
  });
  assert.deepEqual(ensureBrandInProductName('CREATINA INTEGRAL INTEGRALMÉDICA', 'Integralmédica'), {
    name: 'CREATINA INTEGRALMÉDICA',
    brand: 'Integralmédica',
  });
  assert.deepEqual(ensureBrandInProductName('LUVA CALEIRA NC NC EXTREME', 'NC Extreme'), {
    name: 'LUVA CALEIRA NC EXTREME',
    brand: 'NC Extreme',
  });
  assert.deepEqual(ensureBrandInProductName('COTOVELEIRA M HIDRO HIDROLIGHT', 'Hidrolight'), {
    name: 'COTOVELEIRA M HIDROLIGHT',
    brand: 'Hidrolight',
  });
});

test('extractSizeAndFlavorFromName extracts apparel/shoe sizes with null flavor on non-supplements', () => {
  assert.deepEqual(extractSizeAndFlavorFromName('MINI PALMA PRETO G HIDROLIGHT'), {
    sizeLabel: 'G',
    flavor: null,
  });
  assert.deepEqual(extractSizeAndFlavorFromName('SAPATILHA FIBER MULTISPORTS ALL BLUE 41 42'), {
    sizeLabel: '41/42',
    flavor: null,
  });
  assert.deepEqual(
    extractSizeAndFlavorFromName('TÊNIS FIBER FLY BLACK WHITE RECOVERY VERSÃO 3 39'),
    {
      sizeLabel: '39',
      flavor: null,
    },
  );
});

test('normalizeProteinCategories separates Albumina, Beef Protein, Vegan Protein and Whey subtypes cleanly', () => {
  assert.deepEqual(
    normalizeProteinCategories({
      name: 'ALBUMINA 1KG baunilha NATUROVOS REFIL',
      categories: ['Whey Protein'],
    }),
    ['Albumina / Proteína do Ovo'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'beef protein crush unde 900g limonada suiça UNDER LABZ',
      categories: ['Whey Protein'],
    }),
    ['Proteína da Carne'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'CARNIBOL 900G chocolate DARKNESS POTE',
      categories: ['Proteína de Carne'],
    }),
    ['Proteína da Carne'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'ISOFORT PLANT 450G CACAU VITAFOR POTE',
      categories: ['Suplementos'],
    }),
    ['Proteína Vegana'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'ISO HYDRO WHEY CRUSH 900G CHOCOBEAR UNDER LABZ',
      categories: ['Whey Protein', 'Whey Isolado'],
    }),
    ['Whey Hidrolisado', 'Whey Isolado', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'ISOLATE PRIME WHEY 900G MORANGO BODYACTION POTE',
      categories: ['Whey Protein', 'Whey Isolado'],
    }),
    ['Whey Hidrolisado', 'Whey Isolado', 'Whey Sem Lactose', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'TASTY WHEY ORIGINAL 900G ADAPTOGEN POTE',
      categories: ['Whey Protein', 'Whey Isolado'],
    }),
    ['Whey 3W / Blend', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: '100% WHEY POTE 900G PISTACHE COM CHOCOLATE BRANCO MAX TITANIUM',
      categories: ['Whey Protein', 'Whey Isolado'],
    }),
    ['Whey Concentrado', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'MASS TITANIUM 17500 SEM LACTOSE SABOR CHOCOLATE 2,4 Kg REFIL',
      categories: ['Hipercalóricos'],
    }),
    ['Hipercalórico'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: '3WHEY FORT 900G COOKIES E CREAM VITAFOR POTE',
      categories: ['Whey Protein', 'Whey Blend'],
    }),
    ['Whey 3W / Blend', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'W100 COOKIES E CREAM 900GR NUTRATA REFIL',
      categories: ['Whey Protein', 'Whey Concentrado'],
    }),
    ['Whey Concentrado', 'Whey Protein'],
  );

  assert.deepEqual(
    normalizeProteinCategories({
      name: 'CREATINA UEVO 300G REFIL',
      categories: ['Creatina'],
    }),
    ['Creatina'],
  );
});

test('buildExistingProductImportUpdateData atualiza apenas estoque, preço, custo e status sem sobrescrever catálogo', () => {
  const updated = buildExistingProductImportUpdateData({
    existingStock: 3,
    existingIsActive: true,
    controlsBatch: false,
    incomingStock: 10,
    incomingPrice: 179.9,
    incomingCost: 95.5,
  });

  assert.equal(updated.canReconcileStock, true);
  assert.equal(updated.stockChanged, true);
  assert.deepEqual(updated.data, {
    price: 179.9,
    cost_price: 95.5,
    stock: 10,
    isActive: true,
    deletedAt: null,
  });
  assert.equal('name' in updated.data, false);
  assert.equal('categories' in updated.data, false);
  assert.equal('ncm' in updated.data, false);

  const batchControlled = buildExistingProductImportUpdateData({
    existingStock: 5,
    existingIsActive: true,
    controlsBatch: true,
    incomingStock: 0,
    incomingPrice: 199.9,
  });

  assert.equal(batchControlled.canReconcileStock, false);
  assert.equal(batchControlled.stockChanged, false);
  assert.deepEqual(batchControlled.data, {
    price: 199.9,
    isActive: true,
    deletedAt: null,
  });
});
