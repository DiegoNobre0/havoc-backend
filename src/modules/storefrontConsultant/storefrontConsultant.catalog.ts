import { prisma } from '../../database/prisma.js';
import type { ConsultantContext } from './storefrontConsultant.schemas.js';
import {
  isKitCatalogRequest,
  isReferentialRequest,
  searchCatalog,
  type CatalogSearchDocument,
} from './storefrontConsultant.search.js';
import { publishableLabelFacts } from './storefrontConsultant.facts.js';
import type { ConsultantCategory } from './storefrontConsultant.intent.js';

type CandidateBase = {
  id: string;
  slug: string;
  name: string;
  description: string;
  imageUrl: string | null;
  price: number;
  available: boolean;
  categories: string[];
  contextMatch?: boolean;
  isBestSeller?: boolean;
};

export type OfficialLabelFacts = {
  manufacturer: string | null;
  manufacturerDomain: string;
  servingSize: string | null;
  servingsPerContainer: string | null;
  usageInstructions: string | null;
  ingredients: string | null;
  allergenStatement: string | null;
  warnings: string[] | null;
  nutritionFacts: Array<{
    nutrient: string;
    amount: string | { value: number; unit: string };
    dailyValuePercent: number | null;
  }> | null;
  source: { url: string; title: string | null; retrievedAt: string };
};

export type ConsultantCandidate =
  | (CandidateBase & { type: 'product'; labelFacts: OfficialLabelFacts | null })
  | (CandidateBase & { type: 'kit' });

export type DietaryConstraint = {
  avoidsLactose: boolean;
  avoidsMilkProtein: boolean;
  prefersVegan: boolean;
};

function normalizeDietaryText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function detectDietaryConstraints(text: string): DietaryConstraint {
  const norm = normalizeDietaryText(text);
  return {
    avoidsLactose:
      /\b(?:intoleran(?:te|cia)|problema\s+(?:com|de)\s+lactose|sem\s+lactose|zero\s+lactose|0%?\s*lactose|nao\s+(?:posso|tomo|consumo)\s+lactose)\b/.test(
        norm,
      ),
    avoidsMilkProtein:
      /\b(?:aplv|alergi[ao]\s+(?:a|ao|de)?\s*(?:proteina\s+do\s+)?leite|alergic[oa]\s+(?:a|ao)\s+leite|sem\s+(?:leite|derivados\s+de\s+leite)|nao\s+(?:posso|consumo)\s+leite)\b/.test(
        norm,
      ),
    prefersVegan: /\b(?:vegan[oa]s?|plant[\s-]*based|proteina\s+vegetal|origem\s+vegetal)\b/.test(
      norm,
    ),
  };
}

export function evaluateCandidateDietaryFlags(candidate: ConsultantCandidate) {
  const categoriesNorm = normalizeDietaryText(candidate.categories.join(' '));
  const nameNorm = normalizeDietaryText(candidate.name);
  const descNorm = normalizeDietaryText(candidate.description);
  const labelTextNorm =
    candidate.type === 'product' && candidate.labelFacts
      ? normalizeDietaryText(
          `${candidate.labelFacts.ingredients ?? ''} ${candidate.labelFacts.allergenStatement ?? ''}`,
        )
      : '';
  const combinedText = `${categoriesNorm} ${nameNorm} ${descNorm} ${labelTextNorm}`;

  const isBeefOrEggOrVeganCategory =
    /\b(?:proteina\s+da\s+carne|albumina|proteina\s+do\s+ovo|proteina\s+vegana)\b/.test(
      categoriesNorm,
    );
  const containsWheyOrMilk =
    /\b(?:whey|soro\s+do\s+leite|casein|contem\s+leite|derivados\s+de\s+leite)\b/.test(
      `${nameNorm} ${labelTextNorm}`,
    ) ||
    (!isBeefOrEggOrVeganCategory && /\bwhey\b/.test(categoriesNorm));

  const isVeganConfirmed =
    /\bproteina\s+vegana\b/.test(categoriesNorm) ||
    (/\b(?:vegan[oa]?|plant[\s-]*based|proteina\s+vegetal|ervilha|arroz)\b/.test(
      `${nameNorm} ${descNorm}`,
    ) &&
      !containsWheyOrMilk &&
      !/\b(?:carne|bovin|ovo|albumina)\b/.test(combinedText));

  const isMilkProteinFree = (isBeefOrEggOrVeganCategory || isVeganConfirmed) && !containsWheyOrMilk;

  const explicitlyLactoseFree =
    /\bwhey\s+sem\s+lactose\b/.test(categoriesNorm) ||
    (/\b(?:sem\s+lactose|zero\s+lactose|0%?\s*lactose|livre\s+de\s+lactose|isento\s+de\s+lactose)\b/.test(
      `${nameNorm} ${descNorm} ${labelTextNorm}`,
    ) &&
      !/\bcontem\s+lactose\b/.test(labelTextNorm));

  const isLactoseFreeConfirmed = isMilkProteinFree || explicitlyLactoseFree;

  return {
    isMilkProteinFree,
    isLactoseFreeConfirmed,
    isVeganConfirmed,
  };
}

export function passesDietaryConstraints(
  candidate: ConsultantCandidate,
  dietary: DietaryConstraint,
): boolean {
  const flags = evaluateCandidateDietaryFlags(candidate);
  if (dietary.prefersVegan && !flags.isVeganConfirmed) return false;
  if (dietary.avoidsMilkProtein && !flags.isMilkProteinFree) return false;
  if (dietary.avoidsLactose && !flags.isLactoseFreeConfirmed) return false;
  return true;
}

export function isBestSellerRequest(content: string): boolean {
  const normalized = content
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /\b(mais\s+vendid[oa]s?|campe[oa]e?s?\s+de\s+venda|o\s+que\s+mais\s+sai|top\s+vendas|populares|mais\s+procurad[oa]s?|me\s+recomenda\s+algo|o\s+que\s+voc[eê]\s+indica)\b/.test(
    normalized,
  );
}

export async function findBestSellerCandidates(limit = 6): Promise<ConsultantCandidate[]> {
  const topItems = await prisma.orderItem.groupBy({
    by: ['productId'],
    _sum: { quantity: true },
    where: {
      productId: { not: null },
      order: {
        status: { in: ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'] },
      },
    },
    orderBy: { _sum: { quantity: 'desc' } },
    take: limit * 2,
  });

  const rankedIds = topItems
    .map((item) => item.productId)
    .filter((id): id is string => Boolean(id));

  const products = await prisma.product.findMany({
    where: {
      isActive: true,
      deletedAt: null,
      stock: { gt: 0 },
      ...(rankedIds.length > 0 ? { id: { in: rankedIds } } : {}),
    },
    select: {
      id: true,
      slug: true,
      name: true,
      description: true,
      imageUrl: true,
      price: true,
      stock: true,
      labelFacts: {
        select: {
          manufacturer: true,
          manufacturerDomain: true,
          sourceUrl: true,
          sourceTitle: true,
          sourceRetrievedAt: true,
          servingSize: true,
          servingsPerContainer: true,
          usageInstructions: true,
          ingredients: true,
          allergenStatement: true,
          warnings: true,
          nutritionFacts: true,
          status: true,
          exactProductMatch: true,
        },
      },
      categories: { select: { name: true } },
    },
    take: limit * 2,
  });

  const rankIndex = new Map(rankedIds.map((id, idx) => [id, idx]));
  const sorted = [...products].sort(
    (a, b) => (rankIndex.get(a.id) ?? 999) - (rankIndex.get(b.id) ?? 999),
  );

  return sorted.slice(0, limit).map((product) => ({
    type: 'product' as const,
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description ?? '',
    imageUrl: product.imageUrl,
    price: Number(product.price),
    available: product.stock > 0,
    categories: product.categories.map((c) => c.name),
    labelFacts: publishableLabelFacts(product.labelFacts),
    isBestSeller: true,
  }));
}

export async function listConsultantCategories(): Promise<ConsultantCategory[]> {
  return prisma.category.findMany({
    where: { deletedAt: null, products: { some: { isActive: true, deletedAt: null } } },
    select: { name: true, slug: true },
    orderBy: { name: 'asc' },
  });
}

export async function findConsultantCandidates(
  content: string,
  context: ConsultantContext,
  recentRecommendationKeys: readonly string[] = [],
  semantic?: {
    categorySlugs: readonly string[];
    catalogTerms: readonly string[];
    itemTypes: readonly ('product' | 'kit')[];
  },
  dietary?: DietaryConstraint,
): Promise<ConsultantCandidate[]> {
  if (!content.trim()) return [];
  const activeDietary = dietary ?? detectDietaryConstraints(content);
  const hasDietaryConstraint =
    activeDietary.avoidsLactose || activeDietary.avoidsMilkProtein || activeDietary.prefersVegan;

  const [products, kits] = await Promise.all([
    prisma.product.findMany({
      where: {
        isActive: true,
        deletedAt: null,
      },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        imageUrl: true,
        price: true,
        stock: true,
        labelFacts: {
          select: {
            manufacturer: true,
            manufacturerDomain: true,
            sourceUrl: true,
            sourceTitle: true,
            sourceRetrievedAt: true,
            servingSize: true,
            servingsPerContainer: true,
            usageInstructions: true,
            ingredients: true,
            allergenStatement: true,
            warnings: true,
            nutritionFacts: true,
            status: true,
            exactProductMatch: true,
          },
        },
        categories: { select: { name: true, slug: true } },
      },
      orderBy: { id: 'asc' },
      take: 600,
    }),
    prisma.kit.findMany({
      where: {
        isActive: true,
        deletedAt: null,
      },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        imageUrl: true,
        finalPrice: true,
        items: {
          select: {
            quantity: true,
            product: {
              select: {
                name: true,
                slug: true,
                stock: true,
                isActive: true,
                deletedAt: true,
                categories: { select: { name: true, slug: true } },
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
      take: 100,
    }),
  ]);

  if (isReferentialRequest(content) && context.item) {
    if (
      context.item.type === 'product' &&
      !products.some(
        (product) => product.id === context.item?.id && product.slug === context.item.slug,
      )
    ) {
      const contextProduct = await prisma.product.findFirst({
        where: {
          id: context.item.id,
          slug: context.item.slug,
          isActive: true,
          deletedAt: null,
        },
        select: {
          id: true,
          slug: true,
          name: true,
          description: true,
          imageUrl: true,
          price: true,
          stock: true,
          labelFacts: {
            select: {
              manufacturer: true,
              manufacturerDomain: true,
              sourceUrl: true,
              sourceTitle: true,
              sourceRetrievedAt: true,
              servingSize: true,
              servingsPerContainer: true,
              usageInstructions: true,
              ingredients: true,
              allergenStatement: true,
              warnings: true,
              nutritionFacts: true,
              status: true,
              exactProductMatch: true,
            },
          },
          categories: { select: { name: true, slug: true } },
        },
      });
      if (contextProduct) products.push(contextProduct);
    }
    if (
      context.item.type === 'kit' &&
      !kits.some((kit) => kit.id === context.item?.id && kit.slug === context.item.slug)
    ) {
      const contextKit = await prisma.kit.findFirst({
        where: {
          id: context.item.id,
          slug: context.item.slug,
          isActive: true,
          deletedAt: null,
        },
        select: {
          id: true,
          slug: true,
          name: true,
          description: true,
          imageUrl: true,
          finalPrice: true,
          items: {
            select: {
              quantity: true,
              product: {
                select: {
                  name: true,
                  slug: true,
                  stock: true,
                  isActive: true,
                  deletedAt: true,
                  categories: { select: { name: true, slug: true } },
                },
              },
            },
          },
        },
      });
      if (contextKit) kits.push(contextKit);
    }
  }

  const indexed: Array<{ candidate: ConsultantCandidate; search: CatalogSearchDocument }> = [
    ...products.map((product) => ({
      search: {
        type: 'product' as const,
        id: product.id,
        slug: product.slug,
        name: product.name,
        available: product.stock > 0,
        categories: product.categories.flatMap((category) => [category.name, category.slug]),
      },
      candidate: {
        type: 'product' as const,
        id: product.id,
        slug: product.slug,
        name: product.name,
        description: product.description ?? '',
        imageUrl: product.imageUrl,
        price: Number(product.price),
        available: product.stock > 0,
        categories: product.categories.flatMap((category) => [category.name, category.slug]),
        contextMatch:
          context.item?.type === 'product' &&
          context.item.id === product.id &&
          context.item.slug === product.slug,
        labelFacts: publishableLabelFacts(product.labelFacts),
      },
    })),
    ...kits.map((kit) => ({
      search: {
        type: 'kit' as const,
        id: kit.id,
        slug: kit.slug,
        name: kit.name,
        available:
          kit.items.length > 0 &&
          kit.items.every(
            ({ product, quantity }) =>
              product.isActive && product.deletedAt === null && product.stock >= quantity,
          ),
        categories: [
          'kit',
          'combo',
          'promoção',
          'promocional',
          ...kit.items.flatMap(({ product }) =>
            product.categories.flatMap((category) => [category.name, category.slug]),
          ),
        ],
        itemNames: kit.items.flatMap(({ product }) => [product.name, product.slug]),
      },
      candidate: {
        type: 'kit' as const,
        id: kit.id,
        slug: kit.slug,
        name: kit.name,
        description: kit.description ?? '',
        imageUrl: kit.imageUrl,
        price: Number(kit.finalPrice),
        available:
          kit.items.length > 0 &&
          kit.items.every(
            ({ product, quantity }) =>
              product.isActive && product.deletedAt === null && product.stock >= quantity,
          ),
        categories: kit.items.flatMap(({ product }) =>
          product.categories.flatMap((category) => [category.name, category.slug]),
        ),
        contextMatch:
          context.item?.type === 'kit' &&
          context.item.id === kit.id &&
          context.item.slug === kit.slug,
      },
    })),
  ];

  const requestedTypes = new Set(
    semantic?.itemTypes.length
      ? semantic.itemTypes
      : isKitCatalogRequest(content)
        ? (['kit'] as const)
        : [],
  );
  const searchable =
    requestedTypes.size > 0
      ? indexed.filter((entry) => requestedTypes.has(entry.search.type))
      : indexed;
  const byKey = new Map(
    searchable.map((entry) => [`${entry.search.type}:${entry.search.id}`, entry]),
  );
  const matched = searchCatalog(
    content,
    searchable.map(({ search }) => search),
    context.item,
  )
    .map(({ document }) => byKey.get(`${document.type}:${document.id}`)!.candidate)
    .filter(
      (candidate) => !hasDietaryConstraint || passesDietaryConstraints(candidate, activeDietary),
    );

  if (hasDietaryConstraint) {
    const normContent = normalizeDietaryText(content);
    const wantsProteinOrWhey =
      /\b(?:proteina|whey|suplemento|opcoes|opcao|albumina|carne|carnibol|vegan|hipercalorico|massa)\b/.test(
        normContent,
      ) ||
      Boolean(semantic && (semantic.categorySlugs.length > 0 || semantic.catalogTerms.length > 0));

    if (wantsProteinOrWhey) {
      const wantsBeef = /\b(?:carne|bovin|carnibol|beef)\b/.test(normContent);
      const wantsEgg = /\b(?:ovo|albumina|clara)\b/.test(normContent);
      const wantsWhey = /\bwhey\b/.test(normContent);
      const wantsMass = /\b(?:hipercalorico|massa)\b/.test(normContent);

      const safeProteinCandidates = searchable
        .map(({ candidate }) => candidate)
        .filter((candidate) => candidate.type === 'product' && candidate.available)
        .filter((candidate) => passesDietaryConstraints(candidate, activeDietary))
        .filter((candidate) => {
          const cats = normalizeDietaryText(candidate.categories.join(' '));
          return (
            /\b(?:whey\s+sem\s+lactose|proteina\s+da\s+carne|albumina|proteina\s+vegana)\b/.test(
              cats,
            ) ||
            (wantsMass && /\bhipercalorico\b/.test(cats)) ||
            /\b(?:sem\s+lactose|zero\s+lactose)\b/.test(normalizeDietaryText(candidate.name))
          );
        });

      const scoreCandidate = (candidate: ConsultantCandidate) => {
        const cats = normalizeDietaryText(candidate.categories.join(' '));
        const name = normalizeDietaryText(candidate.name);
        let score = 0;
        if (wantsBeef && /\bproteina\s+da\s+carne\b/.test(cats)) score += 50;
        if (wantsEgg && /\balbumina\b/.test(cats)) score += 50;
        if (wantsWhey && /\bwhey\s+sem\s+lactose\b/.test(cats)) score += 40;
        if (wantsMass && /\bhipercalorico\b/.test(cats)) score += 45;
        if (activeDietary.prefersVegan && /\bproteina\s+vegana\b/.test(cats)) score += 50;
        // Diversidade / relevância para intolerantes buscando proteína/whey
        if (/\bwhey\s+sem\s+lactose\b/.test(cats)) score += 12;
        if (/\bproteina\s+da\s+carne\b/.test(cats)) score += 10;
        if (/\balbumina\b/.test(cats)) score += 8;
        if (/\bproteina\s+vegana\b/.test(cats)) score += 6;
        if (matched.some((m) => m.id === candidate.id)) score += 5;
        if (/carnibol/.test(name)) score += 2;
        return score;
      };

      const prioritized = [...safeProteinCandidates]
        .sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
        .slice(0, 12);

      if (prioritized.length > 0) return prioritized;
    }
  }

  if (semantic && (semantic.categorySlugs.length > 0 || semantic.catalogTerms.length > 0)) {
    const selectedCategories = new Set(semantic.categorySlugs.map((value) => value.toLowerCase()));
    const terms = semantic.catalogTerms.map((value) => value.toLowerCase());
    const relevance = (entry: (typeof indexed)[number]) => {
      const text = `${entry.candidate.name} ${entry.candidate.description}`.toLowerCase();
      return terms.filter((term) => text.includes(term)).length;
    };
    const semanticMatches = searchable
      .filter(
        ({ search }) =>
          selectedCategories.size === 0 ||
          search.categories.some((category) => selectedCategories.has(category.toLowerCase())),
      )
      .filter((entry) => selectedCategories.size > 0 || relevance(entry) > 0)
      .filter(
        ({ candidate }) =>
          !hasDietaryConstraint || passesDietaryConstraints(candidate, activeDietary),
      )
      .sort((left, right) => {
        const relevanceDifference = relevance(right) - relevance(left);
        if (relevanceDifference !== 0) return relevanceDifference;
        return Number(right.candidate.available) - Number(left.candidate.available);
      })
      .map(({ candidate }) => candidate)
      .slice(0, 12);
    if (semanticMatches.length > 0) return semanticMatches;
  }

  if (!isReferentialRequest(content) || recentRecommendationKeys.length === 0) {
    if (matched.length > 0 || !requestedTypes.has('kit')) return matched;
    return searchable
      .map(({ candidate }) => candidate)
      .sort((left, right) => Number(right.available) - Number(left.available))
      .slice(0, 12);
  }

  const matchedByKey = new Map(
    matched.map((candidate) => [`${candidate.type}:${candidate.id}`, candidate]),
  );
  const recentMatches = recentRecommendationKeys.flatMap((key) => {
    const candidate = matchedByKey.get(key);
    return candidate ? [candidate] : [];
  });
  const contextual = matched.find((candidate) => candidate.contextMatch);
  if (
    contextual &&
    !recentMatches.some(
      (candidate) => candidate.type === contextual.type && candidate.id === contextual.id,
    )
  ) {
    recentMatches.push(contextual);
  }
  if (recentMatches.length > 0) return recentMatches;
  if (matched.length > 0) return matched;

  return recentRecommendationKeys
    .flatMap((key) => {
      const entry = byKey.get(key);
      return entry ? [entry.candidate] : [];
    })
    .slice(0, 8);
}
