import axios from 'axios';
import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import sharp from 'sharp';
import { z } from 'zod';
import { prisma } from '../../../database/prisma.js';
import { redis } from '../../../shared/redis/redis.js';
import { nutritionFactsSchema } from '../productFacts/product-facts.schemas.js';
import { formatImportedProductNameAndPackaging } from './product-import.parser.js';
import {
  canonicalizeBrand,
  ensureBrandInProductName,
  extractSizeAndFlavorFromName,
  normalizeProteinCategories,
} from './product-import.utils.js';
import { fetchPublicSourceDocument } from '../productFacts/product-facts.service.js';
import { isValidGtin } from './stock.utils.js';
import { searchWebImages, searchWebOrganic } from '../../../shared/services/web-search.service.js';

const BARCODE_CACHE_PREFIX = 'catalog:barcode-lookup:v7:';
const BARCODE_CACHE_TTL_SECONDS = 24 * 60 * 60;

const photoCandidateCheckSchema = z.object({
  ok: z.boolean(),
  matchesProduct: z.boolean(),
  matchesBrand: z.boolean(),
  qualityOk: z.boolean(),
  reason: z.string(),
});

const BLOCKED_EVIDENCE_HOSTS = [
  'amazon.',
  'aliexpress.',
  'facebook.com',
  'instagram.com',
  'magazineluiza.com.br',
  'mercadolivre.com.br',
  'shopee.',
  'tiktok.com',
  'youtube.com',
];

const PREFERRED_SUPPLEMENT_HOSTS = [
  'duxnutrition.com',
  'duxhumanhealth.com',
  'gsuplementos.com.br',
  'integralmedica.com.br',
  'maxtitanium.com.br',
  'blackskullusa.com.br',
  'probiotica.com.br',
  'adaptogen.com.br',
  'vitafor.com.br',
  'nutrata.com.br',
  'darkness.com.br',
  'essentialnutrition.com.br',
  'soldiersnutrition.com.br',
  'iridiumlabs.com.br',
  'atlheticanutrition.com.br',
  'naturovos.com.br',
  'drpeanut.com.br',
  'power1one.com.br',
  'madrugaosuplementos.com.br',
  'corpoperfeito.com.br',
  'drogasil.com.br',
  'drogaraia.com.br',
  'paguemenos.com.br',
  'ultrafarma.com.br',
];

export function extractNutritionFocusedExcerpt(text: string, maxChars = 2_500): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;

  const anchorRegex =
    /(?:tabela nutricional|informa[cç][aã]o nutricional|por[cç][aã]o|modo de uso|como tomar|sugest[aã]o de uso|ingredientes|al[eé]rgicos|recomenda[cç][aã]o|advert[eê]ncia|composi[cç][aã]o|valor energ[eé]tico)/gi;
  const windows: Array<{ start: number; end: number }> = [{ start: 0, end: 600 }];
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(cleaned)) !== null && windows.length < 4) {
    const start = Math.max(0, match.index - 150);
    const end = Math.min(cleaned.length, match.index + 850);
    const last = windows[windows.length - 1]!;
    if (start <= last.end + 100) {
      last.end = Math.max(last.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  return windows
    .map(({ start, end }) => cleaned.slice(start, end))
    .join(' ... ')
    .slice(0, maxChars);
}

export const barcodeLookupBodySchema = z.object({
  code: z
    .string()
    .trim()
    .transform((value) => value.replace(/\s+/g, ''))
    .refine(
      isValidGtin,
      'Código de barras inválido. Informe um EAN-8, UPC-A, EAN-13 ou GTIN-14 válido.',
    ),
});

const lookupLabelFactsSchema = z.object({
  manufacturer: z.string().trim().min(1).nullable().optional(),
  servingSize: z.string().trim().min(1).nullable().optional(),
  servingsPerContainer: z.string().trim().min(1).nullable().optional(),
  usageInstructions: z.string().trim().min(1).nullable().optional(),
  ingredients: z.string().trim().min(1).nullable().optional(),
  allergenStatement: z.string().trim().min(1).nullable().optional(),
  warnings: z.array(z.string().trim().min(1)).max(50).nullable().optional(),
  nutritionFacts: nutritionFactsSchema.nullable().optional(),
});

export const barcodeLookupFiscalSchema = z.object({
  ncm: z.string().regex(/^\d{8}$/),
  cest: z
    .string()
    .regex(/^\d{7}$/)
    .nullable(),
  cfop: z.string().regex(/^\d{4}$/),
  csosn: z.enum(['102', '400', '500']),
  origin: z.number().int().min(0).max(8),
  pisCst: z.enum(['49', '99']),
  cofinsCst: z.enum(['49', '99']),
  taxableUnit: z.string().min(1),
  fiscalNote: z.string().nullable().optional(),
});

export type BarcodeLookupFiscal = z.infer<typeof barcodeLookupFiscalSchema>;

export const barcodeLookupResultSchema = z.object({
  code: z.string(),
  found: z.boolean(),
  source: z.enum(['OPEN_FOOD_FACTS', 'WEB_SEARCH_AI', 'AI_ESTIMATE', 'NOT_FOUND']),
  sourceUrl: z.string().nullable().optional(),
  sourceTitle: z.string().nullable().optional(),
  manufacturerDomain: z.string().nullable().optional(),
  confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
  message: z.string().nullable().optional(),
  product: z.object({
    name: z.string().nullable().optional(),
    brand: z.string().nullable().optional(),
    sizeLabel: z.string().nullable().optional(),
    flavor: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    suggestedCategoryName: z.string().nullable().optional(),
    imageUrl: z.string().nullable().optional(),
  }),
  labelFacts: lookupLabelFactsSchema,
  fiscal: barcodeLookupFiscalSchema.optional(),
});

export type BarcodeLookupResult = z.infer<typeof barcodeLookupResultSchema>;

export function inferSimplesNacionalFiscal(input: {
  name?: string | null | undefined;
  categoryName?: string | null | undefined;
  description?: string | null | undefined;
  suggestedNcm?: string | null | undefined;
  suggestedCest?: string | null | undefined;
}): BarcodeLookupFiscal {
  const aiNcm = input.suggestedNcm?.replace(/\D/g, '') ?? '';
  const aiCest = input.suggestedCest?.replace(/\D/g, '') ?? '';
  const haystack = `${input.name ?? ''} ${input.categoryName ?? ''} ${input.description ?? ''}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  let ncm = /^\d{8}$/.test(aiNcm) ? aiNcm : '';
  let label = 'Suplementos / Preparações alimentícias (Simples Nacional ME)';

  if (!ncm) {
    if (/(coqueteleira|squeeze|garrafa|shaker|misturador)/.test(haystack)) {
      ncm = '39241000';
      label = 'Utilidades plásticas / Coqueteleira (Simples Nacional ME)';
    } else if (/(pasta de amendoim|amendoim)/.test(haystack)) {
      ncm = '20081100';
      label = 'Pasta de amendoim / Preparação alimentícia (Simples Nacional ME)';
    } else if (/(barra|bombom|chocolate|wafer|cookie)/.test(haystack)) {
      ncm = '18063210';
      label = 'Barra / Preparação com cacau (Simples Nacional ME)';
    } else if (
      /(camiseta|regata|short|bermuda|legging|top|moletom|vestuario|roupa)/.test(haystack)
    ) {
      ncm = '61091000';
      label = 'Vestuário fitness (Simples Nacional ME)';
    } else if (/(tenis|calcado|chinelo|sapato)/.test(haystack)) {
      ncm = '64041100';
      label = 'Calçados esportivos (Simples Nacional ME)';
    } else if (/(luva|strap|cinto|corda|elastico|munhequeira|joelheira|esportiv)/.test(haystack)) {
      ncm = '95069100';
      label = 'Artigos e acessórios esportivos (Simples Nacional ME)';
    } else if (/(bebida|energetico|isotonico|agua|suco|ready to drink|rtd)/.test(haystack)) {
      ncm = '22029900';
      label = 'Bebidas não alcoólicas / Energéticos (Simples Nacional ME)';
    } else {
      ncm = '21069030';
      label = 'Suplementos alimentares (Simples Nacional ME)';
    }
  }

  return {
    ncm,
    cest: /^\d{7}$/.test(aiCest) ? aiCest : null,
    cfop: '5102',
    csosn: '102',
    origin: 0,
    pisCst: '49',
    cofinsCst: '49',
    taxableUnit: 'UN',
    fiscalNote: `${label} · CNPJ ME 66.407.643/0001-62 (BA).`,
  };
}

type NutritionRow = z.infer<typeof nutritionFactsSchema>[number];

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^(?:n[aã]o\s+informad[oa]\.?|n\/a|na|nenhum|indispon[ií]vel\.?)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function stripTrackingParams(urlString: string | null): string | null {
  if (!urlString) return null;
  try {
    const parsed = new URL(urlString);
    parsed.searchParams.delete('srsltid');
    parsed.searchParams.delete('utm_source');
    parsed.searchParams.delete('entry_path');
    return parsed.toString();
  } catch {
    return urlString;
  }
}

function formatNutrientAmount(value: unknown, unit: string): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    const formatted = Number.isInteger(value)
      ? String(value)
      : value.toFixed(1).replace(/\.0$/, '');
    return `${formatted} ${unit}`;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value.replace(',', '.'));
    if (Number.isFinite(numeric) && numeric >= 0) {
      const formatted = Number.isInteger(numeric)
        ? String(numeric)
        : numeric.toFixed(1).replace(/\.0$/, '');
      return `${formatted} ${unit}`;
    }
  }
  return null;
}

function parseServingGrams(servingSize: string | null | undefined): number | null {
  if (!servingSize) return null;
  const match = servingSize.match(/(\d+(?:[.,]\d+)?)\s*(?:g|gr|gramas|ml)\b/i);
  if (!match?.[1]) return null;
  const val = Number(match[1].replace(',', '.'));
  return Number.isFinite(val) && val > 0 ? val : null;
}

function parsePackageGrams(
  sizeLabel: string | null | undefined,
  name: string | null | undefined,
): number | null {
  const source = `${sizeLabel ?? ''} ${name ?? ''}`;
  const kgMatch = source.match(/(\d+(?:[.,]\d+)?)\s*kg\b/i);
  if (kgMatch?.[1]) {
    const val = Number(kgMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0) return val * 1000;
  }
  const gMatch = source.match(/(\d+(?:[.,]\d+)?)\s*g\b/i);
  if (gMatch?.[1]) {
    const val = Number(gMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 50) return val;
  }
  return null;
}

function inferUnitForNutrient(nutrient: string): string {
  const norm = nutrient.toLowerCase();
  if (/energ|calor|kcal/i.test(norm)) return 'kcal';
  if (
    /s[oó]dio|cafe[ií]na|ferro|zinco|c[aá]lcio|magn[eé]sio|pot[aá]ssio|vitamina\s*c|b1|b2|b3|b5|b6/i.test(
      norm,
    )
  ) {
    return 'mg';
  }
  if (/vitamina\s*[ad]|b12|biotina|sel[eê]nio|cromo|[aá]cido\s*f[oó]lico/i.test(norm)) return 'mcg';
  return 'g';
}

function parseAmountInGrams(amount: string): number | null {
  const m = amount.match(/(\d+(?:[.,]\d+)?)\s*(kg|mg|mcg|µg|g)\b/i);
  if (!m?.[1] || !m?.[2]) return null;
  const num = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'kg') return num * 1000;
  if (unit === 'g') return num;
  if (unit === 'mg') return num / 1000;
  return num / 1_000_000;
}

export function sanitizeNutritionFactsPayload(input: {
  nutritionFacts: NutritionRow[] | null | undefined;
  servingSize: string | null | undefined;
  servingsPerContainer: string | null | undefined;
  sizeLabel?: string | null;
  name?: string | null;
}): {
  nutritionFacts: NutritionRow[] | null;
  servingSize: string | null;
  servingsPerContainer: string | null;
} {
  let servingSize = cleanOptionalText(input.servingSize);
  if (servingSize) {
    servingSize = servingSize.replace(/^por[çc][aã]o\s*(?:de\s*)?/i, '').trim() || null;
  }

  let servingsPerContainer = cleanOptionalText(input.servingsPerContainer);
  const servingGrams = parseServingGrams(servingSize);
  const packageGrams = parsePackageGrams(input.sizeLabel, input.name);

  if (packageGrams && servingGrams && servingGrams >= 2 && packageGrams > servingGrams) {
    const expectedServings = Math.round(packageGrams / servingGrams);
    const currentNumMatch = servingsPerContainer?.match(/(\d+(?:[.,]\d+)?)/);
    const currentNum = currentNumMatch?.[1] ? Number(currentNumMatch[1].replace(',', '.')) : null;
    if (
      !currentNum ||
      !Number.isFinite(currentNum) ||
      currentNum <= 0 ||
      Math.abs(currentNum - expectedServings) / expectedServings > 0.25
    ) {
      servingsPerContainer = String(expectedServings);
    }
  }

  const rawRows = Array.isArray(input.nutritionFacts) ? input.nutritionFacts : [];
  const cleanedRows: NutritionRow[] = [];

  for (const row of rawRows) {
    const nutrient = cleanOptionalText(row?.nutrient);
    const rawAmount =
      typeof row?.amount === 'object' && row?.amount !== null && 'value' in row.amount
        ? `${row.amount.value} ${row.amount.unit}`
        : row?.amount;
    let amount = cleanOptionalText(rawAmount);
    if (!nutrient || !amount) continue;
    amount = amount.replace(/[≈~]/g, '').replace(/\s+/g, ' ').trim();
    if (/^(?:-|n\/a|na|nd|null|undefined)$/i.test(amount)) continue;

    if (/^\d+(?:[.,]\d+)?$/.test(amount)) {
      amount = `${amount} ${inferUnitForNutrient(nutrient)}`;
    }

    let dailyValuePercent: number | null = null;
    const rawDv: unknown = row?.dailyValuePercent;
    if (typeof rawDv === 'number' && Number.isFinite(rawDv)) {
      dailyValuePercent = rawDv;
    } else if (typeof rawDv === 'string') {
      const cleanedDv = rawDv.replace(/[%≈~\s]/g, '').replace(',', '.');
      const parsedDv = Number(cleanedDv);
      if (cleanedDv.length > 0 && Number.isFinite(parsedDv)) {
        dailyValuePercent = parsedDv;
      }
    }

    cleanedRows.push({
      nutrient,
      amount,
      dailyValuePercent,
    });
  }

  if (cleanedRows.length === 0) {
    return {
      nutritionFacts: null,
      servingSize,
      servingsPerContainer,
    };
  }

  // Validação física: evita que tabelas de 100g sejam gravadas como porção de 30g ou tenham macros absurdos
  if (servingGrams && servingGrams > 0) {
    let macroGramsSum = 0;
    let kcalValue = 0;
    for (const row of cleanedRows) {
      const lower = row.nutrient.toLowerCase();
      const amountText =
        typeof row.amount === 'string' ? row.amount : `${row.amount.value} ${row.amount.unit}`;
      if (/energ|calor/i.test(lower)) {
        const kcalMatch = amountText.match(/(\d+(?:[.,]\d+)?)\s*kcal/i);
        if (kcalMatch?.[1]) {
          kcalValue = Number(kcalMatch[1].replace(',', '.'));
        }
      } else if (
        /(prote[ií]na|carboidrato|gordura\s*tota|lip[ií]deo|fibra)/i.test(lower) &&
        !/saturada|trans/i.test(lower)
      ) {
        const g = parseAmountInGrams(amountText);
        if (g !== null) macroGramsSum += g;
      }
    }

    if (macroGramsSum > servingGrams * 1.2 || (servingGrams <= 60 && kcalValue > 500)) {
      return {
        nutritionFacts: null,
        servingSize,
        servingsPerContainer,
      };
    }
  }

  return {
    nutritionFacts: cleanedRows,
    servingSize,
    servingsPerContainer,
  };
}

function pickNutrimentValue(
  nutriments: Record<string, unknown>,
  baseKey: string,
  preferServing: boolean,
  servingScaleFactor: number | null,
): unknown {
  if (preferServing && nutriments[`${baseKey}_serving`] !== undefined) {
    return nutriments[`${baseKey}_serving`];
  }
  if (nutriments[`${baseKey}_100g`] !== undefined) {
    const val100 = nutriments[`${baseKey}_100g`];
    if (servingScaleFactor !== null && typeof val100 === 'number' && Number.isFinite(val100)) {
      return Number((val100 * servingScaleFactor).toFixed(2));
    }
    if (servingScaleFactor !== null && typeof val100 === 'string') {
      const num = Number(val100.replace(',', '.'));
      if (Number.isFinite(num)) {
        return Number((num * servingScaleFactor).toFixed(2));
      }
    }
    return val100;
  }
  return nutriments[baseKey];
}

function inferFlavorFromText(text: string | null): string | null {
  if (!text) return null;
  const match = text.match(
    /\b(chocolate(?:\s+belga)?|baunilha|morango|cookies(?:\s*(?:&|and|e)?\s*cream)?|lim[aã]o|laranja|uva|melancia|ma[cç][aã]\s*verde|frutas\s*(?:vermelhas|tropicais)|sem\s*sabor|natural|neutro|caramelo|banana|abacaxi|maracuj[aá]|a[cç]a[ií]|caf[eé]|menta)\b/i,
  );
  return match?.[0] ? match[0].trim() : null;
}

function inferSizeLabel(rawProduct: Record<string, unknown>, name: string | null): string | null {
  const quantity = cleanOptionalText(rawProduct.quantity);
  if (quantity) return quantity;

  const productQty = rawProduct.product_quantity;
  const productUnit = cleanOptionalText(rawProduct.product_quantity_unit);
  if (
    (typeof productQty === 'number' || typeof productQty === 'string') &&
    String(productQty).trim() &&
    productUnit
  ) {
    return `${String(productQty).trim()}${productUnit}`;
  }

  if (name) {
    const sizeMatch = name.match(
      /\b(\d+(?:[.,]\d+)?\s*(?:kg|g|mg|ml|l|c[aá]ps(?:ulas)?|tabs?|tabletes|comprimidos|sach[eê]s|doses))\b/i,
    );
    if (sizeMatch?.[1]) return sizeMatch[1].replace(/\s+/g, '');
  }
  return null;
}

function humanizeOpenFoodFactsAllergens(raw: string | null): string | null {
  if (!raw) return null;
  if (!/\b(?:en|pt|fr|es):[a-z-]+/i.test(raw)) return raw;
  const tagMap: Record<string, string> = {
    eggs: 'ovos',
    milk: 'leite e derivados',
    soybeans: 'soja',
    gluten: 'glúten',
    peanuts: 'amendoim',
    nuts: 'castanhas',
    wheat: 'trigo',
    fish: 'peixe',
    crustaceans: 'crustáceos',
  };
  const items = raw
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^[a-z]{2}:/i, '')
        .toLowerCase(),
    )
    .filter(Boolean)
    .map((key) => tagMap[key] ?? key);
  return items.length > 0 ? `Contém ${items.join(', ')}.` : null;
}

export function normalizeOpenFoodFactsProduct(
  code: string,
  rawProduct: Record<string, unknown>,
): BarcodeLookupResult {
  const name =
    cleanOptionalText(rawProduct.product_name_pt) ??
    cleanOptionalText(rawProduct.product_name) ??
    cleanOptionalText(rawProduct.generic_name_pt) ??
    cleanOptionalText(rawProduct.generic_name);

  const rawBrands = cleanOptionalText(rawProduct.brands);
  const brand = rawBrands ? rawBrands.split(',')[0]!.trim() : null;
  const sizeLabel = inferSizeLabel(rawProduct, name);
  const flavor =
    cleanOptionalText(
      rawProduct.flavors_tags && Array.isArray(rawProduct.flavors_tags)
        ? String(rawProduct.flavors_tags[0] ?? '').replace(/^[a-z]{2}:/, '')
        : null,
    ) ?? inferFlavorFromText(name);
  const imageUrl =
    cleanOptionalText(rawProduct.image_front_url) ?? cleanOptionalText(rawProduct.image_url);
  const ingredients =
    cleanOptionalText(rawProduct.ingredients_text_pt) ??
    cleanOptionalText(rawProduct.ingredients_text);
  const allergenStatement = humanizeOpenFoodFactsAllergens(
    cleanOptionalText(rawProduct.allergens_from_ingredients) ??
      cleanOptionalText(rawProduct.allergens),
  );
  const servingSize = cleanOptionalText(rawProduct.serving_size);

  const nutriments =
    rawProduct.nutriments && typeof rawProduct.nutriments === 'object'
      ? (rawProduct.nutriments as Record<string, unknown>)
      : null;

  const nutritionFacts: NutritionRow[] = [];
  let effectiveServingSize = servingSize;
  if (nutriments) {
    const preferServing = Boolean(servingSize);
    const hasAnyServingValue =
      preferServing &&
      ['energy-kcal_serving', 'proteins_serving', 'carbohydrates_serving', 'fat_serving'].some(
        (k) => nutriments[k] !== undefined,
      );
    const parsedServingGrams = parseServingGrams(servingSize);
    const servingScaleFactor =
      preferServing && !hasAnyServingValue && parsedServingGrams && parsedServingGrams <= 300
        ? parsedServingGrams / 100
        : null;
    if (preferServing && !hasAnyServingValue && servingScaleFactor === null) {
      effectiveServingSize = '100g';
    }

    const nutrientMap: Array<{ key: string; label: string; defaultUnit: string }> = [
      { key: 'energy-kcal', label: 'Valor energético', defaultUnit: 'kcal' },
      { key: 'proteins', label: 'Proteínas', defaultUnit: 'g' },
      { key: 'carbohydrates', label: 'Carboidratos', defaultUnit: 'g' },
      { key: 'sugars', label: 'Açúcares totais', defaultUnit: 'g' },
      { key: 'fat', label: 'Gorduras totais', defaultUnit: 'g' },
      { key: 'saturated-fat', label: 'Gorduras saturadas', defaultUnit: 'g' },
      { key: 'fiber', label: 'Fibra alimentar', defaultUnit: 'g' },
      { key: 'sodium', label: 'Sódio', defaultUnit: 'g' },
    ];

    for (const entry of nutrientMap) {
      const rawValue = pickNutrimentValue(nutriments, entry.key, preferServing, servingScaleFactor);
      const unitFromApi = cleanOptionalText(nutriments[`${entry.key}_unit`]);
      const unit = unitFromApi ?? entry.defaultUnit;
      const amount = formatNutrientAmount(rawValue, unit);
      if (amount) {
        nutritionFacts.push({
          nutrient: entry.label,
          amount,
          dailyValuePercent: null,
        });
      }
    }
  }

  const sanitizedOff = sanitizeNutritionFactsPayload({
    nutritionFacts,
    servingSize: effectiveServingSize ?? (nutritionFacts.length > 0 ? '100g' : null),
    servingsPerContainer: null,
    sizeLabel,
    name,
  });

  const finalOffNutrition = sanitizedOff.nutritionFacts ?? [];
  const hasUsefulData = Boolean(name || brand || ingredients || finalOffNutrition.length > 0);
  const sourceUrl = `https://world.openfoodfacts.org/product/${encodeURIComponent(code)}`;

  return {
    code,
    found: hasUsefulData,
    source: hasUsefulData ? 'OPEN_FOOD_FACTS' : 'NOT_FOUND',
    sourceUrl: hasUsefulData ? sourceUrl : null,
    sourceTitle: name ? `${name} — Open Food Facts` : null,
    manufacturerDomain: hasUsefulData ? 'world.openfoodfacts.org' : null,
    confidence: name && finalOffNutrition.length > 0 ? 'HIGH' : hasUsefulData ? 'MEDIUM' : 'LOW',
    message: hasUsefulData
      ? 'Dados encontrados na base aberta Open Food Facts.'
      : 'Produto não encontrado na base Open Food Facts.',
    product: {
      name,
      brand,
      sizeLabel,
      flavor,
      description: null,
      suggestedCategoryName: null,
      imageUrl,
    },
    labelFacts: {
      manufacturer: brand,
      servingSize: sanitizedOff.servingSize,
      servingsPerContainer: sanitizedOff.servingsPerContainer,
      usageInstructions: null,
      ingredients,
      allergenStatement,
      warnings: null,
      nutritionFacts: sanitizedOff.nutritionFacts,
    },
  };
}

const aiConsolidationSchema = z.object({
  found: z.boolean(),
  name: z.string().trim().min(1).nullable(),
  brand: z.string().trim().min(1).nullable(),
  sizeLabel: z.string().trim().min(1).nullable(),
  flavor: z.string().trim().min(1).nullable(),
  description: z.string().trim().min(1).nullable(),
  suggestedCategoryName: z.string().trim().min(1).nullable(),
  packaging: z.enum(['POTE', 'REFIL', 'SACHE']).nullable().optional(),
  suggestedNcm: z.string().trim().min(1).nullable().optional(),
  suggestedCest: z.string().trim().min(1).nullable().optional(),
  sourceUrl: z.string().trim().min(1).nullable(),
  sourceTitle: z.string().trim().min(1).nullable(),
  servingSize: z.string().trim().min(1).nullable(),
  servingsPerContainer: z.string().trim().min(1).nullable(),
  usageInstructions: z.string().trim().min(1).nullable(),
  ingredients: z.string().trim().min(1).nullable(),
  allergenStatement: z.string().trim().min(1).nullable(),
  warnings: z.array(z.string().trim().min(1)).nullable(),
  nutritionFacts: z
    .array(
      z.object({
        nutrient: z.string().trim().min(1),
        amount: z.string().trim().min(1),
        dailyValuePercent: z.number().finite().nonnegative().nullable(),
      }),
    )
    .nullable(),
});

type SerperOrganicResult = { link?: unknown; title?: unknown; snippet?: unknown };

export class ProductBarcodeLookupService {
  private async fetchOpenFoodFacts(code: string): Promise<BarcodeLookupResult | null> {
    try {
      const response = await axios.get<{ status?: number; product?: Record<string, unknown> }>(
        `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`,
        {
          timeout: 6_000,
          headers: { 'User-Agent': 'HavocSuplementos/1.0 (contato@havocsuplementos.shop)' },
          validateStatus: (status) => status >= 200 && status < 500,
        },
      );
      if (response.status !== 200 || response.data?.status !== 1 || !response.data.product) {
        return null;
      }
      const normalized = normalizeOpenFoodFactsProduct(code, response.data.product);
      return normalized.found ? normalized : null;
    } catch (error) {
      console.error('enrichWithAi error:', error);
      return null;
    }
  }

  private async searchWebByBarcode(code: string) {
    try {
      const results = await this.runSerperTextQuery(
        `"${code}" suplemento OR whey OR creatina OR produto`,
      );
      if (results.length > 0) return results;
      const fallbackWithKeyword = await this.runSerperTextQuery(`${code} suplemento`);
      if (fallbackWithKeyword.length > 0) return fallbackWithKeyword;
      return await this.runSerperTextQuery(`${code}`);
    } catch {
      return [];
    }
  }

  private async runSerperTextQuery(q: string) {
    return searchWebOrganic(q, { limit: 6 });
  }

  private async searchWithOpenAiWeb(query: string): Promise<{
    links: Array<{ link: string; title: string; snippet: string }>;
    pages: Array<{ url: string; title: string; excerpt: string }>;
  }> {
    // OpenAI web_search_preview tem cobrança por pesquisa além dos tokens; desativado por padrão para evitar gasto inesperado.
    if (process.env.ENABLE_OPENAI_WEB_SEARCH !== 'true') {
      return { links: [], pages: [] };
    }
    const openaiKey = process.env.OPENAI_API_KEY?.trim();
    if (!openaiKey) return { links: [], pages: [] };

    try {
      const openai = new OpenAI({ apiKey: openaiKey });
      const model = process.env.OPENAI_PRODUCT_FACTS_MODEL?.trim() || 'gpt-4o-mini';
      const response = await openai.responses.create({
        model,
        tools: [{ type: 'web_search_preview' }],
        input: query,
      });

      const links: Array<{ link: string; title: string; snippet: string }> = [];
      const seen = new Set<string>();
      for (const item of response.output ?? []) {
        if (item.type !== 'message') continue;
        for (const chunk of item.content ?? []) {
          if (chunk.type !== 'output_text' || !Array.isArray(chunk.annotations)) continue;
          for (const ann of chunk.annotations) {
            if (ann.type !== 'url_citation' || typeof ann.url !== 'string') continue;
            const cleanUrl = stripTrackingParams(ann.url);
            if (!cleanUrl || seen.has(cleanUrl)) continue;
            seen.add(cleanUrl);
            links.push({
              link: cleanUrl,
              title:
                typeof ann.title === 'string' && ann.title.trim() ? ann.title.trim() : cleanUrl,
              snippet: 'Fonte recuperada via busca web OpenAI.',
            });
          }
        }
      }

      const summary = response.output_text?.trim() ?? '';
      const pages: Array<{ url: string; title: string; excerpt: string }> = [];
      if (summary && links[0]) {
        pages.push({
          url: links[0].link,
          title: links[0].title,
          excerpt: summary.slice(0, 2_500),
        });
      }
      return { links: links.slice(0, 6), pages };
    } catch (error) {
      console.error('searchWithOpenAiWeb error:', error);
      return { links: [], pages: [] };
    }
  }

  private async searchImageByQuery(
    code: string,
    productName?: string | null,
  ): Promise<string | null> {
    const cleanName = productName?.trim();
    const query = cleanName
      ? /\b(?:refil|sach[eê]|pote)\b/i.test(cleanName)
        ? `${cleanName} suplemento fundo branco`
        : `${cleanName} suplemento pote fundo branco`
      : `"${code}" suplemento`;

    const urls = await searchWebImages(query, { limit: 5 });
    return urls[0] ?? null;
  }

  private async fetchOgImageCandidates(sourceUrls: string[]): Promise<string[]> {
    const candidates: string[] = [];
    const unique = [...new Set(sourceUrls)].slice(0, 2);
    await Promise.allSettled(
      unique.map(async (url) => {
        try {
          const host = new URL(url).hostname.toLowerCase();
          if (BLOCKED_EVIDENCE_HOSTS.some((blocked) => host.includes(blocked))) return;
          const res = await axios.get<string>(url, {
            timeout: 5_000,
            maxContentLength: 1_500_000,
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
            },
          });
          const html = String(res.data ?? '');
          for (const m of html.matchAll(
            /<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]+content=["'](https?:\/\/[^"']+)["']/gi,
          )) {
            if (m[1]) candidates.push(m[1]);
          }
          for (const m of html.matchAll(
            /<meta[^>]+content=["'](https?:\/\/[^"']+)["'][^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["']/gi,
          )) {
            if (m[1]) candidates.push(m[1]);
          }
        } catch {
          // Ignore unreachable page metadata.
        }
      }),
    );
    return [...new Set(candidates)].slice(0, 4);
  }

  private async fetchBingImageCandidates(query: string): Promise<string[]> {
    if (!query.trim()) return [];
    try {
      const res = await axios.get<string>(
        `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&first=1`,
        {
          timeout: 6_000,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          },
        },
      );
      const html = String(res.data ?? '');
      const urls = [...html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&]+?)&quot;/g)]
        .map((m) => m[1] ?? '')
        .filter((u) => u && !/\.(?:svg|gif)(?:$|\?)/i.test(u));
      return [...new Set(urls)].slice(0, 5);
    } catch {
      return [];
    }
  }

  private async resolveValidatedProductImage(input: {
    code: string;
    name?: string | null | undefined;
    brand?: string | null | undefined;
    sizeLabel?: string | null | undefined;
    flavor?: string | null | undefined;
    initialImageUrl?: string | null | undefined;
    sourceUrls?: string[] | undefined;
  }): Promise<string | null> {
    const candidates: string[] = [];
    const addCandidate = (url?: string | null) => {
      if (typeof url === 'string' && /^https?:\/\//i.test(url) && !candidates.includes(url)) {
        candidates.push(url);
      }
    };

    addCandidate(input.initialImageUrl);
    if (/^\d{8,14}$/.test(input.code.trim())) {
      addCandidate(`https://cdn-cosmos.bluesoft.com.br/products/${input.code.trim()}`);
    }
    if (input.sourceUrls?.length) {
      const ogImgs = await this.fetchOgImageCandidates(input.sourceUrls);
      for (const u of ogImgs) addCandidate(u);
    }
    const cleanName = (input.name ?? '')
      .replace(/\b(?:POTE|REFIL|SACH[EÊ])\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (candidates.length < 2 && cleanName) {
      const bingImgs = await this.fetchBingImageCandidates(
        `${cleanName} ${input.brand ?? ''}`.trim(),
      );
      for (const u of bingImgs) addCandidate(u);
    }
    if (candidates.length < 2) {
      addCandidate(await this.searchImageByQuery(input.code, input.name));
    }
    if (candidates.length === 0) return null;

    const openaiKey = process.env.OPENAI_API_KEY?.trim();
    const openai = openaiKey ? new OpenAI({ apiKey: openaiKey }) : null;
    let visionChecks = 0;
    const MAX_VISION_CHECKS = 2;

    for (const candidateUrl of candidates.slice(0, 4)) {
      if (visionChecks >= MAX_VISION_CHECKS) break;
      try {
        const res = await axios.get<ArrayBuffer>(candidateUrl, {
          responseType: 'arraybuffer',
          timeout: 5_500,
          maxContentLength: 5 * 1024 * 1024,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          },
        });
        const ct = String(res.headers['content-type'] ?? '')
          .split(';')[0]!
          .trim()
          .toLowerCase();
        const isGenericBinary = ct === '' || ct === 'application/octet-stream';
        if (
          (!ct.startsWith('image/') && !isGenericBinary) ||
          ct.includes('svg') ||
          ct.includes('gif')
        ) {
          continue;
        }
        const raw = Buffer.from(res.data);
        if (raw.byteLength < 3_000) continue;
        const meta = await sharp(raw)
          .metadata()
          .catch(() => null);
        if (
          !meta ||
          !meta.format ||
          !['jpeg', 'png', 'webp'].includes(meta.format) ||
          !meta.width ||
          !meta.height ||
          meta.width < 200 ||
          meta.height < 200
        ) {
          continue;
        }

        if (!openai) return candidateUrl;

        const previewJpeg = await sharp(raw)
          .resize({ width: 512, withoutEnlargement: true })
          .jpeg({ quality: 75 })
          .toBuffer();
        try {
          visionChecks += 1;
          const check = await openai.chat.completions.parse({
            model: 'gpt-4o-mini',
            temperature: 0,
            messages: [
              {
                role: 'system',
                content: [
                  'Você verifica se a foto candidata corresponde exatamente ao produto e marca informados para cadastro em loja online.',
                  '- Considere REFIL e POUCH como o mesmo tipo de embalagem.',
                  '- Reprove (ok: false) se aparecer logomarca claramente diferente da marca esperada, produto errado, banner promocional poluído ou imagem cortada/ilegível.',
                  '- Aprove (ok: true) apenas quando matchesProduct && matchesBrand && qualityOk.',
                ].join('\n'),
              },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      name: input.name,
                      brand: input.brand,
                      sizeLabel: input.sizeLabel,
                      flavor: input.flavor,
                    }),
                  },
                  {
                    type: 'image_url',
                    image_url: {
                      url: `data:image/jpeg;base64,${previewJpeg.toString('base64')}`,
                      detail: 'low',
                    },
                  },
                ],
              },
            ],
            response_format: zodResponseFormat(photoCandidateCheckSchema, 'barcode_image_check'),
          });
          const parsed = check.choices[0]?.message?.parsed;
          if (parsed?.ok && parsed.matchesProduct && parsed.matchesBrand && parsed.qualityOk) {
            return candidateUrl;
          }
        } catch {
          // When OpenAI quota is temporarily exhausted, keep the first valid downloaded candidate image.
          return candidateUrl;
        }
      } catch {
        // Ignore broken image link or failed download and test next candidate.
      }
    }
    return null;
  }

  private async lookupLocalCatalog(code: string): Promise<BarcodeLookupResult | null> {
    try {
      const record = await prisma.productBarcode.findUnique({
        where: { code },
        include: {
          product: {
            include: {
              categories: { select: { name: true } },
              labelFacts: true,
            },
          },
        },
      });
      const prod = record?.product;
      if (!prod || prod.deletedAt) return null;

      const formatted = formatImportedProductNameAndPackaging(prod.name, {
        description: prod.description ?? null,
      });
      const fallbackFiscal = inferSimplesNacionalFiscal({
        name: formatted.name,
        categoryName: prod.categories[0]?.name ?? null,
        description: prod.description ?? null,
        suggestedNcm: prod.ncm ?? null,
        suggestedCest: prod.cest ?? null,
      });
      const validCsosn =
        prod.csosn === '102' || prod.csosn === '400' || prod.csosn === '500'
          ? prod.csosn
          : fallbackFiscal.csosn;
      const validPis =
        prod.pisCst === '49' || prod.pisCst === '99' ? prod.pisCst : fallbackFiscal.pisCst;
      const validCofins =
        prod.cofinsCst === '49' || prod.cofinsCst === '99'
          ? prod.cofinsCst
          : fallbackFiscal.cofinsCst;

      return {
        code,
        found: true,
        source: 'WEB_SEARCH_AI',
        sourceUrl: prod.labelFacts?.sourceUrl ?? null,
        sourceTitle: `${formatted.name} — Catálogo Havoc`,
        manufacturerDomain: prod.labelFacts?.manufacturerDomain ?? null,
        confidence: 'HIGH',
        message: 'Produto encontrado no catálogo local Havoc com dados fiscais configurados.',
        product: {
          name: formatted.name,
          brand: prod.brand ?? null,
          sizeLabel: prod.sizeLabel ?? null,
          flavor: prod.flavor ?? null,
          description: prod.description ?? null,
          suggestedCategoryName: prod.categories[0]?.name ?? null,
          imageUrl: prod.imageUrl ?? null,
        },
        fiscal: {
          ncm: prod.ncm && /^\d{8}$/.test(prod.ncm) ? prod.ncm : fallbackFiscal.ncm,
          cest: prod.cest && /^\d{7}$/.test(prod.cest) ? prod.cest : fallbackFiscal.cest,
          cfop: prod.cfop && /^\d{4}$/.test(prod.cfop) ? prod.cfop : fallbackFiscal.cfop,
          csosn: validCsosn,
          origin: typeof prod.origin === 'number' ? prod.origin : fallbackFiscal.origin,
          pisCst: validPis,
          cofinsCst: validCofins,
          taxableUnit: prod.taxableUnit ?? fallbackFiscal.taxableUnit,
          fiscalNote: fallbackFiscal.fiscalNote ?? null,
        },
        labelFacts: {
          manufacturer: prod.labelFacts?.manufacturer ?? prod.brand ?? null,
          servingSize: prod.labelFacts?.servingSize ?? null,
          servingsPerContainer: prod.labelFacts?.servingsPerContainer ?? null,
          usageInstructions: prod.labelFacts?.usageInstructions ?? null,
          ingredients: prod.labelFacts?.ingredients ?? null,
          allergenStatement: prod.labelFacts?.allergenStatement ?? null,
          warnings: Array.isArray(prod.labelFacts?.warnings)
            ? (prod.labelFacts.warnings as string[])
            : null,
          nutritionFacts: Array.isArray(prod.labelFacts?.nutritionFacts)
            ? (prod.labelFacts.nutritionFacts as NutritionRow[])
            : null,
        },
      };
    } catch (error) {
      console.error('enrichWithAi error:', error);
      return null;
    }
  }

  private rankWebCandidates(results: Array<{ link: string; title: string; snippet: string }>) {
    return results
      .filter((item) => {
        try {
          const host = new URL(item.link).hostname.toLowerCase();
          return !BLOCKED_EVIDENCE_HOSTS.some((blocked) => host.includes(blocked));
        } catch {
          return false;
        }
      })
      .sort((a, b) => {
        const score = (item: { link: string; title: string; snippet: string }) => {
          const host = new URL(item.link).hostname.toLowerCase();
          const hasPreferredHost = PREFERRED_SUPPLEMENT_HOSTS.some((pref) => host.includes(pref))
            ? 20
            : 0;
          const text = `${item.title} ${item.snippet}`.toLowerCase();
          const hasLabelCue = /(tabela|nutricional|modo de uso|como tomar|ingredientes)/.test(text)
            ? 10
            : 0;
          return hasPreferredHost + hasLabelCue;
        };
        return score(b) - score(a);
      });
  }

  private async fetchWebPagesEvidence(
    results: Array<{ link: string; title: string; snippet: string }>,
    limit = 2,
  ): Promise<Array<{ url: string; title: string; excerpt: string }>> {
    const candidates = this.rankWebCandidates(results).slice(0, limit);
    if (candidates.length === 0) return [];

    const fetched = await Promise.allSettled(
      candidates.map(async (item) => {
        const doc = await Promise.race([
          fetchPublicSourceDocument(item.link),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 8_000)),
        ]);
        return {
          url: doc.url,
          title: item.title,
          excerpt: extractNutritionFocusedExcerpt(doc.text),
        };
      }),
    );

    return fetched.flatMap((res) => (res.status === 'fulfilled' ? [res.value] : []));
  }

  private async enrichWithAi(params: {
    code: string;
    offResult: BarcodeLookupResult | null;
    webResults: Array<{ link: string; title: string; snippet: string }>;
    webPages?: Array<{ url: string; title: string; excerpt: string }>;
    categories: string[];
    hints?: {
      productName?: string | null;
      brand?: string | null;
      skipNutrition?: boolean;
    };
  }): Promise<BarcodeLookupResult | null> {
    const openaiKey = process.env.OPENAI_API_KEY?.trim();
    if (!openaiKey) return null;

    const openai = new OpenAI({ apiKey: openaiKey });
    const model = process.env.OPENAI_PRODUCT_FACTS_MODEL?.trim() || 'gpt-4o-mini';

    const evidencePayload = {
      ean: params.code || null,
      catalogHint: params.hints
        ? {
            productName: params.hints.productName ?? null,
            brand: params.hints.brand ?? null,
            isAccessoryOrNonFood: Boolean(params.hints.skipNutrition),
          }
        : null,
      availableCategories: params.categories,
      openFoodFacts: params.offResult
        ? {
            product: params.offResult.product,
            labelFacts: params.offResult.labelFacts,
            sourceUrl: params.offResult.sourceUrl,
          }
        : null,
      webResults: params.webResults,
      webPages: params.webPages ?? [],
    };

    try {
      const completion = await openai.chat.completions.parse({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: [
              'Você é um especialista em catálogo de suplementos alimentares e produtos fitness no Brasil.',
              'Sua tarefa é consolidar evidências reais obtidas pelo código de barras (EAN/GTIN), busca web e conteúdo das páginas fornecidas em um objeto estruturado completo para o cadastro e página de detalhes da loja HAVOC.',
              'REGRAS ESTRITAS:',
              '1) Nunca invente números de tabela nutricional (nutritionFacts), quantidade de ingredientes ou alergênicos específicos. Só preencha nutritionFacts se esses valores existirem explicitamente nas evidências fornecidas (openFoodFacts, webResults ou webPages). Se isAccessoryOrNonFood for true, mantenha nutritionFacts: null.',
              '2) Extraia o máximo possível de dados reais presentes em openFoodFacts e webPages: servingSize (porção — evite "115 g" ou peso total do pote se houver porção real na web), servingsPerContainer (rendimento / porções por embalagem), usageInstructions (modo de uso / como tomar completo e claro em PT-BR), ingredients, allergenStatement (traduza tags como "en:eggs", "en:milk", "en:soybeans", "en:gluten" para português claro, ex: "Contém ovos."), warnings e nutritionFacts (em português, incluindo dailyValuePercent quando houver).',
              '3) Se não houver evidência suficiente para identificar com segurança o produto, retorne found: false.',
              '4) Em description, gere uma descrição comercial clara e objetiva em português (2 a 3 frases) destacando para que serve o produto e seu diferencial, sem promessas médicas.',
              '5) Em suggestedCategoryName, escolha exatamente um nome da lista availableCategories se algum fizer sentido; caso contrário, retorne null. NUNCA sugira "Whey Protein" para Albumina/Proteína do Ovo, Beef Protein/Proteína da Carne, Proteína Vegana ou Hipercalórico; para Whey real, prefira o subtipo exato (Whey Concentrado, Whey Isolado, Whey Hidrolisado, Whey 3W / Blend ou Whey Sem Lactose).',
              '6) Extraia sizeLabel (ex: "900g", "1kg", "90 Cápsulas", "300g", "500ml") e flavor (ex: "Chocolate", "Baunilha", "Natural", "Sem Sabor") quando identificados no nome ou evidências.',
              '7) Em suggestedNcm, informe o código NCM brasileiro de 8 dígitos mais adequado ao produto (ex: "21069030" para suplementos alimentares, "20081100" para pasta de amendoim, "22029900" para bebidas energéticas, "39241000" para coqueteleiras, "61091000" para camisetas) para venda varejista no Simples Nacional (ME - Bahia).',
              '8) Em packaging, SOMENTE classifique como "REFIL", "SACHE" ou "POTE" se houver menção ou evidência explícita da embalagem (ex: refil, pouch, pacote, sachê, pote). Se a embalagem NÃO estiver confirmada nas evidências, retorne packaging: null e nunca invente "POTE" ou "REFIL" no nome.',
              '9) Em sourceUrl e sourceTitle, informe exatamente a URL e o título da fonte em webPages, webResults ou openFoodFacts de onde os dados nutricionais/modo de uso foram extraídos.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify(evidencePayload),
          },
        ],
        response_format: zodResponseFormat(aiConsolidationSchema, 'barcode_product_enrichment'),
      });

      const parsed = completion.choices[0]?.message?.parsed;
      if (!parsed || !parsed.found) return null;

      const off = params.offResult;
      const validSourceUrls = new Set([
        ...(off?.sourceUrl ? [off.sourceUrl] : []),
        ...(params.webPages ?? []).map((p) => p.url),
        ...params.webResults.map((r) => r.link),
      ]);
      const chosenSourceUrl = stripTrackingParams(
        (parsed.sourceUrl && validSourceUrls.has(parsed.sourceUrl) ? parsed.sourceUrl : null) ??
          params.webPages?.[0]?.url ??
          off?.sourceUrl ??
          params.webResults[0]?.link ??
          null,
      );
      let domain: string | null = null;
      if (chosenSourceUrl) {
        try {
          domain = new URL(chosenSourceUrl).hostname.replace(/^www\./i, '').toLowerCase();
        } catch {
          domain = off?.manufacturerDomain ?? null;
        }
      } else {
        domain = off?.manufacturerDomain ?? null;
      }

      const offNutrition = off?.labelFacts.nutritionFacts ?? null;
      const aiNutrition = parsed.nutritionFacts ?? null;
      const aiHasDv = Boolean(aiNutrition?.some((r) => r.dailyValuePercent !== null));
      const offHasDv = Boolean(offNutrition?.some((r) => r.dailyValuePercent !== null));
      const finalNutrition =
        aiNutrition &&
        aiNutrition.length > 0 &&
        (!offNutrition ||
          aiNutrition.length > offNutrition.length ||
          (aiHasDv && (!offHasDv || aiNutrition.length >= offNutrition.length)))
          ? aiNutrition
          : offNutrition && offNutrition.length > 0
            ? offNutrition
            : null;

      const rawProductName = parsed.name ?? off?.product.name ?? params.hints?.productName ?? null;
      const normalizedBrand = canonicalizeBrand(
        parsed.brand ?? off?.product.brand ?? params.hints?.brand ?? null,
      );
      const packagedName = rawProductName
        ? formatImportedProductNameAndPackaging(rawProductName, {
            packaging: parsed.packaging ?? null,
            description: parsed.description ?? off?.product.description ?? null,
          }).name
        : null;
      const brandedOutcome = packagedName
        ? ensureBrandInProductName(packagedName, normalizedBrand)
        : { name: null, brand: normalizedBrand };
      const formattedName = brandedOutcome.name;
      const resolvedBrand = brandedOutcome.brand ?? normalizedBrand;
      const fromNameMeta = extractSizeAndFlavorFromName(formattedName ?? rawProductName ?? '');
      const resolvedSizeLabel =
        parsed.sizeLabel ?? off?.product.sizeLabel ?? fromNameMeta.sizeLabel ?? null;
      const resolvedFlavor = parsed.flavor ?? off?.product.flavor ?? fromNameMeta.flavor ?? null;
      const resolvedServingSize =
        parsed.servingSize ??
        (off?.labelFacts.servingSize && off.labelFacts.servingSize !== '100g'
          ? off.labelFacts.servingSize
          : off?.labelFacts.servingSize) ??
        null;

      const normalizedSuggestedCategories = normalizeProteinCategories({
        name: formattedName ?? rawProductName ?? '',
        description: parsed.description ?? off?.product.description ?? null,
        ingredients: parsed.ingredients ?? off?.labelFacts.ingredients ?? null,
        allergenStatement: parsed.allergenStatement ?? off?.labelFacts.allergenStatement ?? null,
        categories: parsed.suggestedCategoryName ? [parsed.suggestedCategoryName] : [],
      });
      const resolvedSuggestedCategoryName =
        normalizedSuggestedCategories[0] ?? parsed.suggestedCategoryName ?? null;

      const sanitizedAi = sanitizeNutritionFactsPayload({
        nutritionFacts: finalNutrition,
        servingSize: resolvedServingSize,
        servingsPerContainer:
          parsed.servingsPerContainer ?? off?.labelFacts.servingsPerContainer ?? null,
        sizeLabel: resolvedSizeLabel,
        name: formattedName ?? rawProductName ?? null,
      });

      return {
        code: params.code,
        found: true,
        source: off && !params.webPages?.length ? 'OPEN_FOOD_FACTS' : 'WEB_SEARCH_AI',
        sourceUrl: chosenSourceUrl,
        sourceTitle:
          parsed.sourceTitle ??
          params.webPages?.[0]?.title ??
          off?.sourceTitle ??
          params.webResults[0]?.title ??
          null,
        manufacturerDomain: domain,
        confidence:
          sanitizedAi.nutritionFacts && parsed.usageInstructions
            ? 'HIGH'
            : off || params.webPages?.length
              ? 'MEDIUM'
              : 'LOW',
        message: off
          ? 'Dados do Open Food Facts enriquecidos com página web e IA.'
          : 'Dados identificados na busca web e estruturados pela IA.',
        product: {
          name: formattedName,
          brand: resolvedBrand,
          sizeLabel: resolvedSizeLabel,
          flavor: resolvedFlavor,
          description: parsed.description ?? off?.product.description ?? null,
          suggestedCategoryName: resolvedSuggestedCategoryName,
          imageUrl: off?.product.imageUrl ?? null,
        },
        fiscal: inferSimplesNacionalFiscal({
          name: formattedName,
          categoryName: resolvedSuggestedCategoryName,
          description: parsed.description ?? off?.product.description ?? null,
          suggestedNcm: parsed.suggestedNcm ?? null,
          suggestedCest: parsed.suggestedCest ?? null,
        }),
        labelFacts: {
          manufacturer: resolvedBrand ?? off?.labelFacts.manufacturer ?? null,
          servingSize: sanitizedAi.servingSize,
          servingsPerContainer: sanitizedAi.servingsPerContainer,
          usageInstructions: cleanOptionalText(
            parsed.usageInstructions ?? off?.labelFacts.usageInstructions ?? null,
          ),
          ingredients: cleanOptionalText(parsed.ingredients ?? off?.labelFacts.ingredients ?? null),
          allergenStatement: cleanOptionalText(
            parsed.allergenStatement ?? off?.labelFacts.allergenStatement ?? null,
          ),
          warnings:
            parsed.warnings && parsed.warnings.length > 0
              ? parsed.warnings
              : (off?.labelFacts.warnings ?? null),
          nutritionFacts: sanitizedAi.nutritionFacts,
        },
      };
    } catch (error) {
      console.error('enrichWithAi error:', error);
      return null;
    }
  }

  async lookup(rawCode: string): Promise<BarcodeLookupResult> {
    const code = rawCode.trim().replace(/\s+/g, '');
    const cacheKey = `${BARCODE_CACHE_PREFIX}${code}`;

    const cachedRaw = await redis.get(cacheKey).catch(() => null);
    if (cachedRaw) {
      try {
        const parsed = barcodeLookupResultSchema.safeParse(JSON.parse(cachedRaw));
        if (parsed.success) return parsed.data;
      } catch {
        // Ignora cache corrompido e consulta novamente.
      }
    }

    const [offResult, activeCategories] = await Promise.all([
      this.fetchOpenFoodFacts(code),
      prisma.category
        .findMany({
          where: { isActive: true, deletedAt: null },
          select: { name: true },
          orderBy: { name: 'asc' },
        })
        .catch(() => [] as Array<{ name: string }>),
    ]);

    const hasPackagingCue = Boolean(
      offResult?.product.name &&
      /\b(?:pote|refil|sach[eê]|pouch|pacote)\b/i.test(offResult.product.name),
    );
    const needWebSearch =
      !offResult ||
      !offResult.labelFacts.nutritionFacts?.length ||
      !offResult.labelFacts.usageInstructions ||
      !offResult.product.imageUrl ||
      !hasPackagingCue;
    const webResults = needWebSearch ? await this.searchWebByBarcode(code) : [];
    let webPages =
      webResults.length > 0 &&
      (!offResult?.labelFacts.nutritionFacts?.length || !offResult.labelFacts.usageInstructions)
        ? await this.fetchWebPagesEvidence(webResults, 2)
        : [];

    if (
      process.env.ENABLE_OPENAI_WEB_SEARCH === 'true' &&
      needWebSearch &&
      webPages.length === 0 &&
      (!offResult?.labelFacts.nutritionFacts?.length || !offResult.labelFacts.usageInstructions)
    ) {
      const nameOrCodeHint = offResult?.product.name
        ? `${offResult.product.name} ${offResult.product.brand ?? ''} (EAN ${code})`
        : `Produto código de barras EAN ${code} suplemento`;
      const openAiWeb = await this.searchWithOpenAiWeb(
        `${nameOrCodeHint}: nome completo com marca, tabela nutricional completa com todos os nutrientes e %VD, porção, rendimento, modo de uso, ingredientes e alergênicos.`,
      );
      if (openAiWeb.links.length > 0) {
        const seen = new Set(webResults.map((r) => r.link));
        for (const l of openAiWeb.links) {
          if (!seen.has(l.link)) {
            seen.add(l.link);
            webResults.push(l);
          }
        }
      }
      if (openAiWeb.pages.length > 0) {
        webPages = openAiWeb.pages;
      }
    }

    let finalResult: BarcodeLookupResult | null = null;

    if (offResult || webResults.length > 0) {
      finalResult = await this.enrichWithAi({
        code,
        offResult,
        webResults,
        webPages,
        categories: activeCategories.map((c) => c.name),
      });
    }

    if (!finalResult && offResult) {
      const normalizedBrand = canonicalizeBrand(offResult.product.brand);
      const packagedName = offResult.product.name
        ? formatImportedProductNameAndPackaging(offResult.product.name, {
            description: offResult.product.description ?? null,
          }).name
        : null;
      const brandedOutcome = packagedName
        ? ensureBrandInProductName(packagedName, normalizedBrand)
        : { name: null, brand: normalizedBrand };
      finalResult = {
        ...offResult,
        product: {
          ...offResult.product,
          name: brandedOutcome.name,
          brand: brandedOutcome.brand ?? normalizedBrand,
        },
        fiscal: inferSimplesNacionalFiscal({
          name: brandedOutcome.name,
          categoryName: offResult.product.suggestedCategoryName,
          description: offResult.product.description,
        }),
      };
    }

    if (!finalResult && webResults.length > 0) {
      const top = webResults[0]!;
      let domain: string | null;
      try {
        domain = new URL(top.link).hostname.replace(/^www\./i, '').toLowerCase();
      } catch {
        domain = null;
      }
      const rawWebTitle = top.title.split('|')[0]?.split('-')[0]?.trim() ?? top.title;
      const formattedWebName = formatImportedProductNameAndPackaging(rawWebTitle, {
        description: top.snippet,
      }).name;
      finalResult = {
        code,
        found: true,
        source: 'WEB_SEARCH_AI',
        sourceUrl: top.link,
        sourceTitle: top.title,
        manufacturerDomain: domain,
        confidence: 'LOW',
        message: 'Produto encontrado na busca web. Revise os campos antes de salvar.',
        product: {
          name: formattedWebName,
          brand: null,
          sizeLabel: inferSizeLabel({}, top.title),
          flavor: inferFlavorFromText(`${top.title} ${top.snippet}`),
          description: top.snippet,
          suggestedCategoryName: null,
          imageUrl: null,
        },
        fiscal: inferSimplesNacionalFiscal({
          name: formattedWebName,
          description: top.snippet,
        }),
        labelFacts: {
          manufacturer: null,
          servingSize: null,
          servingsPerContainer: null,
          usageInstructions: null,
          ingredients: null,
          allergenStatement: null,
          warnings: null,
          nutritionFacts: null,
        },
      };
    }

    if (finalResult) {
      const validatedImage = await this.resolveValidatedProductImage({
        code,
        name: finalResult.product.name,
        brand: finalResult.product.brand,
        sizeLabel: finalResult.product.sizeLabel,
        flavor: finalResult.product.flavor,
        initialImageUrl: finalResult.product.imageUrl,
        sourceUrls: [
          ...(finalResult.sourceUrl ? [finalResult.sourceUrl] : []),
          ...webResults.map((w) => w.link),
        ],
      });
      finalResult = {
        ...finalResult,
        product: { ...finalResult.product, imageUrl: validatedImage },
        message: validatedImage
          ? `${finalResult.message ?? 'Dados preenchidos'} Foto validada por IA.`
          : finalResult.message,
      };
    }

    if (!finalResult) {
      const localResult = await this.lookupLocalCatalog(code);
      if (localResult) {
        finalResult = localResult;
      }
    }

    if (!finalResult) {
      return {
        code,
        found: false,
        source: 'NOT_FOUND',
        sourceUrl: null,
        sourceTitle: null,
        manufacturerDomain: null,
        confidence: 'LOW',
        message:
          'Não encontramos este código de barras na internet nem nas bases públicas. Preencha os dados manualmente.',
        product: {
          name: null,
          brand: null,
          sizeLabel: null,
          flavor: null,
          description: null,
          suggestedCategoryName: null,
          imageUrl: null,
        },
        labelFacts: {
          manufacturer: null,
          servingSize: null,
          servingsPerContainer: null,
          usageInstructions: null,
          ingredients: null,
          allergenStatement: null,
          warnings: null,
          nutritionFacts: null,
        },
      };
    }

    await redis
      .set(cacheKey, JSON.stringify(finalResult), 'EX', BARCODE_CACHE_TTL_SECONDS)
      .catch(() => undefined);

    return finalResult;
  }

  /**
   * Enriquece um item já existente no catálogo combinando código de barras (Open Food Facts + web),
   * páginas de produto/fabricante e IA para preencher ficha nutricional, modo de uso, sabor, tamanho e descrição.
   */
  async enrichCatalogItem(input: {
    productName: string;
    brand?: string | null;
    barcode?: string | null;
    categories?: string[];
    skipNutrition?: boolean;
  }): Promise<BarcodeLookupResult> {
    const code = input.barcode?.trim().replace(/\s+/g, '') ?? '';
    const hasBarcode = Boolean(code && isValidGtin(code));
    const categories = input.categories ?? [];

    const offResult =
      hasBarcode && !input.skipNutrition ? await this.fetchOpenFoodFacts(code) : null;
    const barcodeWebResults = hasBarcode ? await this.searchWebByBarcode(code) : [];

    let combinedWebResults = [...barcodeWebResults];
    const hasNutritionInOff = Boolean(offResult?.labelFacts.nutritionFacts?.length);
    const hasUsageInOff = Boolean(offResult?.labelFacts.usageInstructions);

    if (!input.skipNutrition && (!hasNutritionInOff || !hasUsageInOff)) {
      const cleanName = input.productName.trim();
      const brandHint =
        input.brand && !cleanName.toLowerCase().includes(input.brand.toLowerCase())
          ? ` ${input.brand}`
          : '';
      const nameQuery = `${cleanName}${brandHint} tabela nutricional modo de uso ingredientes`;
      const nameResults = await this.runSerperTextQuery(nameQuery).catch(() => []);
      const seenLinks = new Set(combinedWebResults.map((r) => r.link));
      for (const res of nameResults) {
        if (!seenLinks.has(res.link)) {
          seenLinks.add(res.link);
          combinedWebResults.push(res);
        }
      }
      combinedWebResults = combinedWebResults.slice(0, 8);
    } else if (input.skipNutrition && combinedWebResults.length === 0) {
      const cleanName = input.productName.trim();
      combinedWebResults = await this.runSerperTextQuery(cleanName).catch(() => []);
    }

    let webPages =
      !input.skipNutrition && combinedWebResults.length > 0
        ? await this.fetchWebPagesEvidence(combinedWebResults, 2)
        : [];

    if (
      process.env.ENABLE_OPENAI_WEB_SEARCH === 'true' &&
      !input.skipNutrition &&
      webPages.length === 0 &&
      (!hasNutritionInOff || !hasUsageInOff)
    ) {
      const cleanName = input.productName.trim();
      const brandHint =
        input.brand && !cleanName.toLowerCase().includes(input.brand.toLowerCase())
          ? ` ${input.brand}`
          : '';
      const barcodeHint = hasBarcode ? ` (EAN ${code})` : '';
      const openAiWeb = await this.searchWithOpenAiWeb(
        `${cleanName}${brandHint}${barcodeHint}: forneça tabela nutricional completa com todos os nutrientes, porção, rendimento, modo de uso, ingredientes, alergênicos e advertências segundo o fabricante oficial.`,
      );
      if (openAiWeb.links.length > 0) {
        const seenLinks = new Set(combinedWebResults.map((r) => r.link));
        for (const l of openAiWeb.links) {
          if (!seenLinks.has(l.link)) {
            seenLinks.add(l.link);
            combinedWebResults.push(l);
          }
        }
      }
      if (openAiWeb.pages.length > 0) {
        webPages = openAiWeb.pages;
      }
    }

    const enriched = await this.enrichWithAi({
      code: hasBarcode ? code : '',
      offResult,
      webResults: combinedWebResults,
      webPages,
      categories,
      hints: {
        productName: input.productName,
        brand: input.brand ?? null,
        skipNutrition: Boolean(input.skipNutrition),
      },
    });

    if (enriched) return enriched;

    if (offResult) return offResult;

    const meta = extractSizeAndFlavorFromName(input.productName);
    const fallbackBrand = canonicalizeBrand(input.brand ?? null);
    return {
      code,
      found: false,
      source: 'NOT_FOUND',
      sourceUrl: null,
      sourceTitle: null,
      manufacturerDomain: null,
      confidence: 'LOW',
      message: 'Nenhuma fonte web suficiente encontrada.',
      product: {
        name: input.productName,
        brand: fallbackBrand,
        sizeLabel: meta.sizeLabel,
        flavor: meta.flavor,
        description: null,
        suggestedCategoryName: null,
        imageUrl: null,
      },
      labelFacts: {
        manufacturer: fallbackBrand,
        servingSize: null,
        servingsPerContainer: null,
        usageInstructions: null,
        ingredients: null,
        allergenStatement: null,
        warnings: null,
        nutritionFacts: null,
      },
    };
  }
}
