import axios from 'axios';
import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { prisma } from '../../../database/prisma.js';
import { redis } from '../../../shared/redis/redis.js';
import { nutritionFactsSchema } from '../productFacts/product-facts.schemas.js';
import { isValidGtin } from './stock.utils.js';

const BARCODE_CACHE_PREFIX = 'catalog:barcode-lookup:';
const BARCODE_CACHE_TTL_SECONDS = 24 * 60 * 60;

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
});

export type BarcodeLookupResult = z.infer<typeof barcodeLookupResultSchema>;

type NutritionRow = z.infer<typeof nutritionFactsSchema>[number];

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function pickNutrimentValue(
  nutriments: Record<string, unknown>,
  baseKey: string,
  preferServing: boolean,
): unknown {
  if (preferServing && nutriments[`${baseKey}_serving`] !== undefined) {
    return nutriments[`${baseKey}_serving`];
  }
  if (nutriments[`${baseKey}_100g`] !== undefined) {
    return nutriments[`${baseKey}_100g`];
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
  const allergenStatement =
    cleanOptionalText(rawProduct.allergens_from_ingredients) ??
    cleanOptionalText(rawProduct.allergens);
  const servingSize = cleanOptionalText(rawProduct.serving_size);

  const nutriments =
    rawProduct.nutriments && typeof rawProduct.nutriments === 'object'
      ? (rawProduct.nutriments as Record<string, unknown>)
      : null;

  const nutritionFacts: NutritionRow[] = [];
  if (nutriments) {
    const preferServing = Boolean(servingSize);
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
      const rawValue = pickNutrimentValue(nutriments, entry.key, preferServing);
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

  const hasUsefulData = Boolean(name || brand || ingredients || nutritionFacts.length > 0);
  const sourceUrl = `https://world.openfoodfacts.org/product/${encodeURIComponent(code)}`;

  return {
    code,
    found: hasUsefulData,
    source: hasUsefulData ? 'OPEN_FOOD_FACTS' : 'NOT_FOUND',
    sourceUrl: hasUsefulData ? sourceUrl : null,
    sourceTitle: name ? `${name} — Open Food Facts` : null,
    manufacturerDomain: hasUsefulData ? 'world.openfoodfacts.org' : null,
    confidence: name && nutritionFacts.length > 0 ? 'HIGH' : hasUsefulData ? 'MEDIUM' : 'LOW',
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
      servingSize: servingSize ?? (nutritionFacts.length > 0 ? '100g' : null),
      servingsPerContainer: null,
      usageInstructions: null,
      ingredients,
      allergenStatement,
      warnings: null,
      nutritionFacts: nutritionFacts.length > 0 ? nutritionFacts : null,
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
    } catch {
      return null;
    }
  }

  private async searchWebByBarcode(code: string) {
    const serperKey = process.env.SERPER_API_KEY?.trim();
    if (!serperKey) return [];

    try {
      const response = await axios.post<{ organic?: SerperOrganicResult[] }>(
        'https://google.serper.dev/search',
        { q: `"${code}" suplemento OR whey OR creatina OR produto`, gl: 'br', hl: 'pt-br', num: 6 },
        {
          timeout: 8_000,
          headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        },
      );

      return (response.data.organic ?? [])
        .filter(
          (item): item is { link: string; title: string; snippet: string } =>
            typeof item.link === 'string' &&
            typeof item.title === 'string' &&
            typeof item.snippet === 'string',
        )
        .slice(0, 6);
    } catch {
      return [];
    }
  }

  private async enrichWithAi(params: {
    code: string;
    offResult: BarcodeLookupResult | null;
    webResults: Array<{ link: string; title: string; snippet: string }>;
    categories: string[];
  }): Promise<BarcodeLookupResult | null> {
    const openaiKey = process.env.OPENAI_API_KEY?.trim();
    if (!openaiKey) return null;

    const openai = new OpenAI({ apiKey: openaiKey });
    const model = process.env.OPENAI_PRODUCT_FACTS_MODEL?.trim() || 'gpt-4o-mini';

    const evidencePayload = {
      ean: params.code,
      availableCategories: params.categories,
      openFoodFacts: params.offResult
        ? {
            product: params.offResult.product,
            labelFacts: params.offResult.labelFacts,
            sourceUrl: params.offResult.sourceUrl,
          }
        : null,
      webResults: params.webResults,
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
              'Sua tarefa é consolidar evidências reais obtidas pelo código de barras (EAN/GTIN) em um objeto estruturado para pré-preencher o cadastro de produto da loja HAVOC.',
              'REGRAS ESTRITAS:',
              '1) Nunca invente números de tabela nutricional, porções, ingredientes ou alergênicos. Só preencha nutritionFacts se esses valores existirem explicitamente nas evidências fornecidas.',
              '2) Se não houver evidência suficiente para identificar com segurança o produto, retorne found: false.',
              '3) Em description, gere uma descrição comercial clara e objetiva em português (2 a 3 frases) destacando para que serve o suplemento e seu diferencial, sem promessas médicas.',
              '4) Em suggestedCategoryName, escolha exatamente um nome da lista availableCategories se algum fizer sentido; caso contrário, retorne null.',
              '5) Extraia sizeLabel (ex: "900g", "300g", "60 cápsulas") e flavor (ex: "Chocolate", "Sem sabor") quando identificados.',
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
      const chosenSourceUrl =
        off?.sourceUrl ?? parsed.sourceUrl ?? params.webResults[0]?.link ?? null;
      let domain: string | null = off?.manufacturerDomain ?? null;
      if (!domain && chosenSourceUrl) {
        try {
          domain = new URL(chosenSourceUrl).hostname.replace(/^www\./i, '').toLowerCase();
        } catch {
          domain = null;
        }
      }

      const finalNutrition =
        off?.labelFacts.nutritionFacts && off.labelFacts.nutritionFacts.length > 0
          ? off.labelFacts.nutritionFacts
          : parsed.nutritionFacts && parsed.nutritionFacts.length > 0
            ? parsed.nutritionFacts
            : null;

      return {
        code: params.code,
        found: true,
        source: off ? 'OPEN_FOOD_FACTS' : 'WEB_SEARCH_AI',
        sourceUrl: chosenSourceUrl,
        sourceTitle: off?.sourceTitle ?? parsed.sourceTitle ?? params.webResults[0]?.title ?? null,
        manufacturerDomain: domain,
        confidence: off && finalNutrition ? 'HIGH' : 'MEDIUM',
        message: off
          ? 'Dados do Open Food Facts enriquecidos com descrição e categoria pela IA.'
          : 'Dados identificados na busca web pelo código de barras e estruturados pela IA.',
        product: {
          name: parsed.name ?? off?.product.name ?? null,
          brand: parsed.brand ?? off?.product.brand ?? null,
          sizeLabel: parsed.sizeLabel ?? off?.product.sizeLabel ?? null,
          flavor: parsed.flavor ?? off?.product.flavor ?? null,
          description: parsed.description ?? off?.product.description ?? null,
          suggestedCategoryName: parsed.suggestedCategoryName ?? null,
          imageUrl: off?.product.imageUrl ?? null,
        },
        labelFacts: {
          manufacturer: parsed.brand ?? off?.labelFacts.manufacturer ?? null,
          servingSize: off?.labelFacts.servingSize ?? parsed.servingSize ?? null,
          servingsPerContainer:
            off?.labelFacts.servingsPerContainer ?? parsed.servingsPerContainer ?? null,
          usageInstructions: parsed.usageInstructions ?? off?.labelFacts.usageInstructions ?? null,
          ingredients: off?.labelFacts.ingredients ?? parsed.ingredients ?? null,
          allergenStatement: off?.labelFacts.allergenStatement ?? parsed.allergenStatement ?? null,
          warnings:
            parsed.warnings && parsed.warnings.length > 0
              ? parsed.warnings
              : (off?.labelFacts.warnings ?? null),
          nutritionFacts: finalNutrition,
        },
      };
    } catch {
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

    const needWebSearch = !offResult || !offResult.labelFacts.nutritionFacts?.length;
    const webResults = needWebSearch ? await this.searchWebByBarcode(code) : [];

    let finalResult: BarcodeLookupResult | null = null;

    if (offResult || webResults.length > 0) {
      finalResult = await this.enrichWithAi({
        code,
        offResult,
        webResults,
        categories: activeCategories.map((c) => c.name),
      });
    }

    if (!finalResult && offResult) {
      finalResult = offResult;
    }

    if (!finalResult && webResults.length > 0) {
      const top = webResults[0]!;
      let domain: string | null;
      try {
        domain = new URL(top.link).hostname.replace(/^www\./i, '').toLowerCase();
      } catch {
        domain = null;
      }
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
          name: top.title.split('|')[0]?.split('-')[0]?.trim() ?? top.title,
          brand: null,
          sizeLabel: inferSizeLabel({}, top.title),
          flavor: inferFlavorFromText(`${top.title} ${top.snippet}`),
          description: top.snippet,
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
          'Não encontramos este código nas bases gratuitas. Preencha os dados manualmente ou informe o domínio do fabricante para sincronizar o rótulo.',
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
}
