import crypto from 'node:crypto';
import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { redis } from '../../../shared/redis/redis.js';
import { logger } from '../../../shared/logger.js';
import {
  isNonSupplementItem,
  normalizeProteinCategories,
  productImportFamilyKey,
} from './product-import.utils.js';
import { searchWebOrganic } from '../../../shared/services/web-search.service.js';

type ImportProduct = { sku: string; name: string };
type SearchResult = { title?: unknown; link?: unknown; snippet?: unknown };

const enrichmentSchema = z.object({
  products: z.array(
    z.object({
      familyKey: z.string().min(1),
      brand: z.string().trim().min(1).max(80).nullable().optional(),
      description: z.string().trim().min(10).max(500).nullable(),
      primaryCategory: z.string().trim().min(2).max(80).nullable(),
      subtypeCategory: z.string().trim().min(2).max(80).nullable(),
      packaging: z.enum(['POTE', 'REFIL', 'SACHE']).nullable(),
      sourceUrl: z.string().trim().min(1).nullable(),
      confidence: z.enum(['high', 'medium', 'low']),
    }),
  ),
});

export type ProductImportEnrichment = z.infer<typeof enrichmentSchema>['products'][number];

async function searchProduct(name: string) {
  const query = isNonSupplementItem(name) ? `${name} fitness` : `${name} suplemento fabricante`;
  const organic = await searchWebOrganic(query, { limit: 4 });
  return organic.flatMap((result) => {
    try {
      const hostname = new URL(result.link).hostname.toLowerCase();
      if (/amazon|facebook|instagram|mercadolivre|shopee|tiktok|youtube/.test(hostname)) return [];
      return [{ title: result.title, url: result.link, snippet: result.snippet }];
    } catch {
      return [];
    }
  });
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  work: (value: T) => Promise<R>,
) {
  const results = Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await work(values[index]!);
      }
    }),
  );
  return results;
}

function cacheKey(familyKey: string) {
  return `catalog:pdf-import:enrichment:v4:${crypto.createHash('sha256').update(familyKey).digest('hex')}`;
}

export async function enrichImportedProducts(
  products: ImportProduct[],
  existingCategories: string[],
) {
  const families = [
    ...new Map(
      products.map((product) => {
        const familyKey = productImportFamilyKey(product.name);
        return [familyKey, { familyKey, representative: product.name }];
      }),
    ).values(),
  ];
  const byFamily = new Map<string, ProductImportEnrichment>();
  const pending: typeof families = [];

  await Promise.all(
    families.map(async (family) => {
      try {
        const cached = await redis.get(cacheKey(family.familyKey));
        if (cached) {
          const parsed = enrichmentSchema.shape.products.element.safeParse(JSON.parse(cached));
          if (parsed.success) byFamily.set(family.familyKey, parsed.data);
          else pending.push(family);
        } else pending.push(family);
      } catch {
        pending.push(family);
      }
    }),
  );

  const researched = await mapConcurrent(pending, 6, async (family) => {
    try {
      return { ...family, sources: await searchProduct(family.representative) };
    } catch (error) {
      logger.warn(
        { err: error, product: family.representative },
        'PDF import product research failed',
      );
      return { ...family, sources: [] };
    }
  });

  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    const openai = new OpenAI({ apiKey: openaiKey });
    const batches: Array<typeof researched> = [];
    for (let index = 0; index < researched.length; index += 10) {
      const batch = researched.slice(index, index + 10).filter((item) => item.sources.length > 0);
      if (batch.length > 0) batches.push(batch);
    }
    await mapConcurrent(batches, 4, async (batch) => {
      try {
        const completion = await openai.chat.completions.parse({
          model: process.env.OPENAI_PRODUCT_FACTS_MODEL?.trim() || 'gpt-4o-mini',
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'Classifique produtos de uma loja brasileira usando exclusivamente os resultados de pesquisa fornecidos. Extraia também `brand` com a marca oficial do produto (ex.: Max Titanium, Integralmédica, Black Skull, Naturovos, Vitafor, Dux Nutrition, Nutrata, Adaptogen, Under Labz, FTW, Probiótica) quando confirmada nos resultados; se não houver certeza, use null em `brand`. Ignore sabor, marca, peso e embalagem como categorias. primaryCategory é o tipo amplo (ex.: Whey Protein, Albumina / Proteína do Ovo, Proteína da Carne, Proteína Vegana, Hipercalórico, Creatina, Snacks e Barrinhas, Acessórios); subtypeCategory é o subtipo confirmado (para Whey Protein use obrigatoriamente Whey Concentrado, Whey Isolado, Whey Hidrolisado, Whey 3W / Blend ou Whey Sem Lactose). NUNCA classifique Albumina / Proteína do Ovo, Beef Protein / Proteína da Carne, Proteína Vegana ou Hipercalórico como Whey Protein. Identifique também packaging como POTE, REFIL (pacote/pouch/stand-up) ou SACHE (sachê/dose única) quando houver evidência; caso contrário use null. Reutilize exatamente o nome de uma categoria existente quando ela representar o conceito. Crie um nome canônico curto em português somente quando o tipo ou subtipo necessário não existir. Um produto em pó de 900g não é snack por conter Protein, Crush ou Cookies; barra, wafer, cookie e pipoca são snacks somente quando esse for o formato real. Não afirme Sem Lactose sem evidência explícita. A descrição deve ser factual e sustentada pelos trechos. sourceUrl deve apontar para a fonte usada. Se as fontes não identificarem o produto, use campos nulos e confidence=low.',
            },
            {
              role: 'user',
              content: JSON.stringify({ existingCategories, products: batch }),
            },
          ],
          response_format: zodResponseFormat(enrichmentSchema, 'pdf_product_enrichment'),
        });
        for (const enrichment of completion.choices[0]?.message.parsed?.products ?? []) {
          const matchedBatchItem = batch.find((item) => item.familyKey === enrichment.familyKey);
          if (!matchedBatchItem) continue;
          const rawCategories = [enrichment.primaryCategory, enrichment.subtypeCategory].filter(
            (value): value is string => Boolean(value),
          );
          const normalizedCats = normalizeProteinCategories({
            name: matchedBatchItem.representative,
            description: enrichment.description,
            categories: rawCategories,
          });
          const primaryCategory =
            normalizedCats.find((c) => c === 'Whey Protein') ??
            normalizedCats[0] ??
            enrichment.primaryCategory;
          const subtypeCategory =
            normalizedCats.find((c) => c !== primaryCategory) ??
            (enrichment.subtypeCategory && enrichment.subtypeCategory !== primaryCategory
              ? enrichment.subtypeCategory
              : null);
          const sanitizedEnrichment = {
            ...enrichment,
            primaryCategory,
            subtypeCategory,
            ...(isNonSupplementItem(matchedBatchItem.representative) ? { packaging: null } : {}),
          };
          byFamily.set(sanitizedEnrichment.familyKey, sanitizedEnrichment);
          if (sanitizedEnrichment.confidence !== 'low') {
            await redis
              .set(
                cacheKey(sanitizedEnrichment.familyKey),
                JSON.stringify(sanitizedEnrichment),
                'EX',
                30 * 24 * 60 * 60,
              )
              .catch(() => undefined);
          }
        }
      } catch (error) {
        logger.warn({ err: error }, 'PDF import product classification failed');
      }
    });
  }

  return new Map(
    products.map((product) => [
      product.sku,
      byFamily.get(productImportFamilyKey(product.name)) ?? null,
    ]),
  );
}
