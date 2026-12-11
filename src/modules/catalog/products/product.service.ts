import { prisma } from '../../../database/prisma.js';
import { deleteKeysByPattern, redis } from '../../../shared/redis/redis.js';
import crypto from 'crypto';
import { imageScraperQueue } from '../../../shared/worker/image-scraper.worker.js';
import { PDFParse } from 'pdf-parse';
import type { FiscalClassificationInput } from '../catalog.schemas.js';
import { pdfImportItemSchema } from '../catalog.schemas.js';
import {
  formatImportedProductNameAndPackaging,
  isClippHtmlBuffer,
  parseClippHtmlExport,
  parseClippInventoryText,
} from './product-import.parser.js';
import { enrichImportedProducts } from './product-import.enrichment.js';
import {
  buildExistingProductImportUpdateData,
  ensureBrandInProductName,
  normalizeProteinCategories,
} from './product-import.utils.js';
import { inferSimplesNacionalFiscal } from './product-barcode-lookup.service.js';
import { productIdentityHash } from '../productFacts/product-facts.identity.js';
import { enqueueProductLabelSync } from '../../../shared/worker/product-label.queue.js';
import { Prisma } from '@prisma/client';
import { AppError } from '../../../shared/errors/AppError.js';
import { StorageService } from '../../../shared/services/storage.service.js';
import { gtinType, isUsableExpirationDate } from './stock.utils.js';

const catalogStorageService = new StorageService();

async function mirrorExternalImageToR2(imageUrl?: string | null): Promise<{
  imageUrl?: string;
  imageKey?: string;
}> {
  const cleanUrl = typeof imageUrl === 'string' ? imageUrl.trim() : '';
  if (!cleanUrl) return {};
  const r2PublicBase = process.env.R2_PUBLIC_URL?.trim().replace(/\/$/, '') ?? '';
  if (r2PublicBase && cleanUrl.startsWith(r2PublicBase)) {
    return { imageUrl: cleanUrl };
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7_000);
    const response = await fetch(cleanUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
      },
    });
    clearTimeout(timeout);
    if (!response.ok) return { imageUrl: cleanUrl };
    const contentType = (response.headers.get('content-type') || '')
      .split(';')[0]!
      .trim()
      .toLowerCase();
    if (!contentType.startsWith('image/')) return { imageUrl: cleanUrl };
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength < 1000) return { imageUrl: cleanUrl };
    const uploaded = await catalogStorageService.uploadFile('products', {
      toBuffer: async () => buffer,
      mimetype: contentType,
    });
    return { imageUrl: uploaded.url, imageKey: uploaded.key };
  } catch {
    return { imageUrl: cleanUrl };
  }
}

async function resolveOrCreateSuggestedCategory(name?: string | null): Promise<string[]> {
  const cleaned = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  const key = normalizedCatalogName(cleaned);
  if (!key || key === 'null' || key === 'undefined') return [];

  const existing = await prisma.category.findMany({
    select: { id: true, name: true, slug: true, deletedAt: true },
  });
  const matched = existing.find((c) => normalizedCatalogName(c.name) === key);
  if (matched) {
    if (matched.deletedAt) {
      await prisma.category.update({
        where: { id: matched.id },
        data: { deletedAt: null, isActive: true },
      });
    }
    return [matched.id];
  }
  const baseSlug = catalogSlug(cleaned);
  let slug = baseSlug;
  let suffix = 2;
  while (existing.some((c) => c.slug === slug)) {
    slug = `${baseSlug}-${suffix++}`;
  }
  const created = await prisma.category.create({
    data: { name: cleaned, slug, isActive: true },
    select: { id: true },
  });
  return [created.id];
}

function normalizedCatalogName(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function catalogSlug(value: string) {
  return normalizedCatalogName(value).replace(/\s+/g, '-');
}

type FiscalFieldSnapshot = {
  ncm?: string | null;
  cest?: string | null;
  cfop?: string | null;
  origin?: number | null;
  csosn?: string | null;
  pisCst?: string | null;
  cofinsCst?: string | null;
  taxableUnit?: string | null;
};

const csosnProfileMap = {
  '102': 'CSOSN_102',
  '400': 'CSOSN_400',
  '500': 'CSOSN_500',
} as const;

export function deriveFiscalClassification(fields: FiscalFieldSnapshot, userId?: string) {
  const csosn = typeof fields.csosn === 'string' ? fields.csosn.trim() : '';
  const fiscalProfile = csosnProfileMap[csosn as keyof typeof csosnProfileMap];
  const ncmValid = /^\d{8}$/.test(fields.ncm ?? '');
  const cfopValid = /^\d{4}$/.test(fields.cfop ?? '');
  const originValid =
    typeof fields.origin === 'number' &&
    Number.isInteger(fields.origin) &&
    fields.origin >= 0 &&
    fields.origin <= 8;
  const cestValid = fiscalProfile !== 'CSOSN_500' || /^\d{7}$/.test(fields.cest ?? '');
  const pisValid = fields.pisCst === '49' || fields.pisCst === '99';
  const cofinsValid = fields.cofinsCst === '49' || fields.cofinsCst === '99';
  const unitValid = typeof fields.taxableUnit === 'string' && fields.taxableUnit.trim().length > 0;

  if (
    fiscalProfile &&
    ncmValid &&
    cfopValid &&
    originValid &&
    cestValid &&
    pisValid &&
    cofinsValid &&
    unitValid
  ) {
    return {
      fiscalStatus: 'CONFIRMED' as const,
      fiscalProfile,
      fiscalSource: 'MANUAL' as const,
      fiscalConfidence: 1,
      fiscalRuleVersion: null,
      fiscalBlockedReason: null,
      fiscalReviewedAt: new Date(),
      fiscalReviewedById: userId ?? null,
    };
  }

  return {
    fiscalStatus: 'PENDING' as const,
    fiscalProfile: null,
    fiscalSource: null,
    fiscalConfidence: null,
    fiscalRuleVersion: null,
    fiscalBlockedReason: null,
    fiscalReviewedAt: null,
    fiscalReviewedById: null,
  };
}

export class ProductService {
  private CACHE_PREFIX = 'catalog:products:';

  private async clearCache() {
    await deleteKeysByPattern(`${this.CACHE_PREFIX}*`);
  }

  private async enqueueLabelSync(productId: string, productName: string, labelVersion = 1) {
    try {
      await enqueueProductLabelSync(productId, productIdentityHash(productName), labelVersion);
      return true;
    } catch (error) {
      console.error(`Erro ao enfileirar dados oficiais de ${productName}:`, error);
      return false;
    }
  }

  async findMany(
    page: number = 1,
    limit: number = 2000,
    search?: string,
    categoryId?: string,
    isActive?: boolean,
    lowStock?: boolean,
  ) {
    // Garante conversão numérica para evitar NaN no skip
    const pageNum = Number(page) || 1;
    const limitNum = Number(limit) || 2000;

    const cacheKey = `${this.CACHE_PREFIX}page:${pageNum}:limit:${limitNum}:search:${search || 'all'}:cat:${categoryId || 'all'}:active:${isActive ?? 'all'}:low:${lowStock ?? 'all'}`;
    const cached = await redis.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const skip = (pageNum - 1) * limitNum;
    const baseWhere: Prisma.ProductWhereInput = { deletedAt: null };

    if (search) {
      baseWhere.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
        { barcodes: { some: { code: { contains: search } } } },
      ];
    }

    if (categoryId) {
      baseWhere.categories = { some: { id: categoryId } };
    }

    if (isActive !== undefined) baseWhere.isActive = isActive;
    const lowStockFilter: Prisma.ProductWhereInput = {
      stock: { lte: prisma.product.fields.stock_min },
    };
    const where: Prisma.ProductWhereInput =
      lowStock === undefined
        ? baseWhere
        : lowStock
          ? { AND: [baseWhere, lowStockFilter] }
          : { AND: [baseWhere, { NOT: lowStockFilter }] };

    const [total, products, lowStockCount] = await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        skip,
        take: limitNum, // 👈 Usa o limite blindado
        include: {
          categories: { select: { id: true, name: true } },
          labelFacts: true,
          barcodes: { orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
          batches: {
            where: { currentQuantity: { gt: 0 } },
            orderBy: { expirationDate: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.product.count({ where: { AND: [baseWhere, lowStockFilter] } }),
    ]);

    const result = {
      data: products,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
        lowStockCount,
      },
    };

    await redis.set(cacheKey, JSON.stringify(result), 'EX', 600);
    return result;
  }

  async create(data: any, userId?: string) {
    // 1. Extraímos o category_ids exato que veio do frontend
    const {
      category_ids,
      categoryIds,
      suggestedCategoryName,
      stock_qty,
      stock,
      manufacturer,
      manufacturerDomain,
      labelSourceUrl,
      labelSourceTitle,
      labelFacts,
      barcodes = [],
      initialBatchCode,
      initialBatchExpirationDate,
      ...rest
    } = data;

    const hasVerifiedLabelInput = Boolean(
      labelFacts &&
      labelSourceUrl &&
      manufacturerDomain &&
      (labelFacts.nutritionFacts?.length ||
        labelFacts.ingredients ||
        labelFacts.servingSize ||
        labelFacts.usageInstructions),
    );

    const rawCatIds: string[] = category_ids || categoryIds || [];
    const catsToConnect =
      rawCatIds.length > 0
        ? rawCatIds
        : await resolveOrCreateSuggestedCategory(suggestedCategoryName);

    if (rest.imageUrl) {
      const mirrored = await mirrorExternalImageToR2(rest.imageUrl);
      if (mirrored.imageUrl) rest.imageUrl = mirrored.imageUrl;
      if (mirrored.imageKey) rest.imageKey = mirrored.imageKey;
    }

    const existingProduct = await prisma.product.findUnique({
      where: { slug: rest.slug },
    });

    if (existingProduct) {
      const hash = crypto.randomBytes(3).toString('hex');
      rest.slug = `${rest.slug}-${hash}`;
    }

    const initialStock = stock_qty ?? stock ?? 0;
    if (
      rest.controlsBatch &&
      initialStock > 0 &&
      (!initialBatchCode || !initialBatchExpirationDate)
    ) {
      throw new AppError('Lote e validade são obrigatórios para o estoque inicial.', 422);
    }
    if (
      rest.controlsBatch &&
      initialStock > 0 &&
      !isUsableExpirationDate(initialBatchExpirationDate)
    ) {
      throw new AppError('A validade do lote inicial deve estar no futuro.', 422);
    }
    const identityHash = productIdentityHash(rest.name);
    const fiscalClassification = deriveFiscalClassification(rest, userId);
    const product = await prisma.$transaction(
      async (tx) => {
        const created = await tx.product.create({
          data: {
            ...rest,
            ...fiscalClassification,
            stock: initialStock,
            categories: catsToConnect
              ? { connect: catsToConnect.map((id: string) => ({ id })) }
              : undefined,
            barcodes:
              barcodes.length > 0
                ? {
                    create: barcodes.map((code: string, index: number) => ({
                      code,
                      type: gtinType(code)!,
                      isPrimary: index === 0,
                    })),
                  }
                : undefined,
            labelFacts: {
              create: {
                ...labelFacts,
                manufacturer,
                manufacturerDomain,
                ...(hasVerifiedLabelInput
                  ? {
                      status: 'SOURCE_MATCHED',
                      exactProductMatch: true,
                      sourceUrl: labelSourceUrl,
                      sourceTitle: labelSourceTitle ?? null,
                      sourceRetrievedAt: new Date(),
                    }
                  : {
                      status: 'PENDING',
                      exactProductMatch: false,
                    }),
                identityHash,
              },
            },
          },
        });

        if (initialStock > 0) {
          let batchId: string | undefined;
          if (rest.controlsBatch) {
            const batch = await tx.stockBatch.create({
              data: {
                productId: created.id,
                code: initialBatchCode,
                expirationDate: initialBatchExpirationDate,
                initialQuantity: initialStock,
                currentQuantity: initialStock,
              },
            });
            batchId = batch.id;
          }
          await tx.stockMovement.create({
            data: {
              productId: created.id,
              ...(batchId !== undefined && { batchId }),
              type: 'INITIAL',
              quantity: initialStock,
              previousStock: 0,
              newStock: initialStock,
              reason: 'Estoque inicial',
              ...(userId !== undefined && { userId }),
            },
          });
        }

        return tx.product.findUniqueOrThrow({
          where: { id: created.id },
          include: {
            labelFacts: true,
            categories: true,
            barcodes: true,
            batches: true,
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    await this.clearCache();
    if (!hasVerifiedLabelInput) {
      await this.enqueueLabelSync(product.id, product.name, product.labelFacts?.version);
    }
    return product;
  }

  async update(id: string, data: any) {
    const {
      category_ids,
      categoryIds,
      suggestedCategoryName,
      stock_qty,
      stock,
      manufacturer,
      manufacturerDomain,
      labelSourceUrl,
      labelSourceTitle,
      labelFacts,
      barcodes,
      ...rest
    } = data;

    const hasVerifiedLabelInput = Boolean(
      labelFacts &&
      labelSourceUrl &&
      manufacturerDomain &&
      (labelFacts.nutritionFacts?.length ||
        labelFacts.ingredients ||
        labelFacts.servingSize ||
        labelFacts.usageInstructions),
    );
    const rawCatIds: string[] | undefined = category_ids || categoryIds;
    const catsToConnect =
      rawCatIds && rawCatIds.length > 0
        ? rawCatIds
        : suggestedCategoryName
          ? await resolveOrCreateSuggestedCategory(suggestedCategoryName)
          : rawCatIds;
    if (rest.imageUrl) {
      const mirrored = await mirrorExternalImageToR2(rest.imageUrl);
      if (mirrored.imageUrl) rest.imageUrl = mirrored.imageUrl;
      if (mirrored.imageKey) rest.imageKey = mirrored.imageKey;
    }
    const fiscalFieldsChanged = [
      'ncm',
      'cest',
      'cfop',
      'origin',
      'csosn',
      'pisCst',
      'cofinsCst',
      'taxableUnit',
    ].some((field) => Object.hasOwn(rest, field));
    const storedProduct = await prisma.product.findUnique({
      where: { id },
      select: {
        name: true,
        stock: true,
        controlsBatch: true,
        labelFacts: true,
        ncm: true,
        cest: true,
        cfop: true,
        origin: true,
        csosn: true,
        pisCst: true,
        cofinsCst: true,
        taxableUnit: true,
      },
    });
    if (!storedProduct) throw new AppError('Produto não encontrado.', 404);
    if (
      rest.controlsBatch !== undefined &&
      rest.controlsBatch !== storedProduct.controlsBatch &&
      storedProduct.stock > 0
    ) {
      throw new AppError('Zere o estoque antes de alterar o controle por lote.', 422);
    }
    const storedLabel = storedProduct?.labelFacts;
    const nextName = typeof rest.name === 'string' ? rest.name : (storedProduct?.name ?? '');
    const sourceIdentityChanged =
      (typeof rest.name === 'string' && rest.name !== storedProduct?.name) ||
      (manufacturer !== undefined && manufacturer !== storedLabel?.manufacturer) ||
      (manufacturerDomain !== undefined && manufacturerDomain !== storedLabel?.manufacturerDomain);
    const invalidateFacts = sourceIdentityChanged || labelFacts !== undefined || !storedLabel;
    const identityHash = productIdentityHash(nextName);

    const product = await prisma.$transaction(async (tx) => {
      if (barcodes !== undefined) {
        await tx.productBarcode.deleteMany({ where: { productId: id } });
        if (barcodes.length > 0) {
          await tx.productBarcode.createMany({
            data: barcodes.map((code: string, index: number) => ({
              productId: id,
              code,
              type: gtinType(code)!,
              isPrimary: index === 0,
            })),
          });
        }
      }
      const mergedFiscal: FiscalFieldSnapshot = {
        ncm: rest.ncm !== undefined ? rest.ncm : storedProduct.ncm,
        cest: rest.cest !== undefined ? rest.cest : storedProduct.cest,
        cfop: rest.cfop !== undefined ? rest.cfop : storedProduct.cfop,
        origin: rest.origin !== undefined ? rest.origin : storedProduct.origin,
        csosn: rest.csosn !== undefined ? rest.csosn : storedProduct.csosn,
        pisCst: rest.pisCst !== undefined ? rest.pisCst : storedProduct.pisCst,
        cofinsCst: rest.cofinsCst !== undefined ? rest.cofinsCst : storedProduct.cofinsCst,
        taxableUnit: rest.taxableUnit !== undefined ? rest.taxableUnit : storedProduct.taxableUnit,
      };
      const updated = await tx.product.update({
        where: { id },
        data: {
          ...rest,
          ...(fiscalFieldsChanged && deriveFiscalClassification(mergedFiscal)),
          categories: catsToConnect
            ? { set: catsToConnect.map((catId: string) => ({ id: catId })) }
            : undefined,
          ...((invalidateFacts ||
            manufacturer !== undefined ||
            manufacturerDomain !== undefined ||
            labelFacts !== undefined) && {
            labelFacts: {
              upsert: {
                create: {
                  ...labelFacts,
                  manufacturer,
                  manufacturerDomain,
                  ...(hasVerifiedLabelInput
                    ? {
                        status: 'SOURCE_MATCHED',
                        exactProductMatch: true,
                        sourceUrl: labelSourceUrl,
                        sourceTitle: labelSourceTitle ?? null,
                        sourceRetrievedAt: new Date(),
                      }
                    : {
                        status: 'PENDING',
                        exactProductMatch: false,
                      }),
                  identityHash,
                },
                update: {
                  ...(manufacturer !== undefined && { manufacturer }),
                  ...(manufacturerDomain !== undefined && { manufacturerDomain }),
                  ...labelFacts,
                  ...(hasVerifiedLabelInput
                    ? {
                        status: 'SOURCE_MATCHED',
                        exactProductMatch: true,
                        sourceUrl: labelSourceUrl,
                        sourceTitle: labelSourceTitle ?? null,
                        sourceRetrievedAt: new Date(),
                        identityHash,
                        nextSyncAt: null,
                        lastSyncErrorCode: null,
                      }
                    : invalidateFacts && {
                        status: 'PENDING',
                        exactProductMatch: false,
                        identityHash,
                        nextSyncAt: null,
                        lastSyncErrorCode: null,
                        version: { increment: 1 },
                      }),
                },
              },
            },
          }),
        },
      });
      return tx.product.findUniqueOrThrow({
        where: { id: updated.id },
        include: {
          labelFacts: true,
          categories: true,
          barcodes: true,
          batches: { where: { currentQuantity: { gt: 0 } }, orderBy: { expirationDate: 'asc' } },
        },
      });
    });

    await this.clearCache();
    if (!hasVerifiedLabelInput && (invalidateFacts || storedLabel?.status === 'PENDING')) {
      await this.enqueueLabelSync(product.id, product.name, product.labelFacts?.version);
    }
    return product;
  }

  async classifyFiscal(id: string, input: FiscalClassificationInput, userId: string) {
    const product = await prisma.product.findFirst({
      where: { id, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new AppError('Produto não encontrado.', 404);

    if (input.status === 'PENDING') {
      await prisma.product.update({
        where: { id },
        data: {
          fiscalStatus: 'PENDING',
          fiscalProfile: null,
          fiscalSource: null,
          fiscalConfidence: null,
          fiscalRuleVersion: null,
          fiscalBlockedReason: null,
          fiscalReviewedAt: null,
          fiscalReviewedById: null,
        },
      });
    } else if (input.status === 'BLOCKED') {
      await prisma.product.update({
        where: { id },
        data: {
          fiscalStatus: 'BLOCKED',
          fiscalBlockedReason: input.blockedReason!,
          fiscalSource: input.source ?? 'MANUAL',
          fiscalConfidence: input.confidence ?? null,
          fiscalRuleVersion: input.ruleVersion ?? null,
          fiscalReviewedAt: new Date(),
          fiscalReviewedById: userId,
        },
      });
    } else {
      const profile = input.profile!;
      await prisma.product.update({
        where: { id },
        data: {
          ncm: input.ncm!,
          cest: input.cest ?? null,
          cfop: input.cfop!,
          origin: input.origin!,
          csosn: profile.slice(-3),
          pisCst: input.pisCst!,
          cofinsCst: input.cofinsCst!,
          taxableUnit: input.taxableUnit!,
          fiscalStatus: input.status,
          fiscalProfile: profile,
          fiscalSource: input.source ?? (input.status === 'CONFIRMED' ? 'MANUAL' : 'AUTOMATIC'),
          fiscalConfidence: input.confidence ?? null,
          fiscalRuleVersion: input.ruleVersion ?? null,
          fiscalBlockedReason: null,
          fiscalReviewedAt: input.status === 'CONFIRMED' ? new Date() : null,
          fiscalReviewedById: input.status === 'CONFIRMED' ? userId : null,
        },
      });
    }

    await this.clearCache();
    return this.findOne(id);
  }
  async findOne(id: string) {
    return prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: {
        categories: true,
        labelFacts: true,
        barcodes: { orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
        batches: { orderBy: { expirationDate: 'asc' } },
      },
    });
  }
  async resolve(code: string) {
    const barcode = await prisma.productBarcode.findUnique({
      where: { code },
      include: {
        product: {
          include: {
            categories: true,
            labelFacts: true,
            barcodes: { orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
            batches: {
              where: { currentQuantity: { gt: 0 } },
              orderBy: { expirationDate: 'asc' },
            },
          },
        },
      },
    });
    if (barcode?.product.deletedAt === null) return barcode.product;

    const product = await prisma.product.findFirst({
      where: { sku: code.trim(), deletedAt: null },
      include: {
        categories: true,
        labelFacts: true,
        barcodes: { orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
        batches: {
          where: { currentQuantity: { gt: 0 } },
          orderBy: { expirationDate: 'asc' },
        },
      },
    });
    if (!product) throw new AppError('Nenhum produto encontrado para o código informado.', 404);
    return product;
  }
  async toggleStatus(id: string, isActive: boolean) {
    const product = await prisma.product.update({
      where: { id },
      data: { isActive },
      select: { id: true, name: true, isActive: true, labelFacts: true },
    });
    await this.clearCache();
    if (isActive && !product.labelFacts) {
      const identityHash = productIdentityHash(product.name);
      const label = await prisma.productLabel.create({
        data: { productId: product.id, status: 'PENDING', identityHash },
      });
      await this.enqueueLabelSync(product.id, product.name, label.version);
    } else if (
      isActive &&
      (product.labelFacts?.status === 'PENDING' ||
        (product.labelFacts?.nextSyncAt && product.labelFacts.nextSyncAt <= new Date()))
    ) {
      await this.enqueueLabelSync(product.id, product.name, product.labelFacts.version);
    }
    return product;
  }

  async softDelete(id: string) {
    const product = await prisma.product.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
    await this.clearCache();
    return product;
  }

  async importFromPDF(fileBuffer: Buffer, options?: { skipAiEnrichment?: boolean }) {
    let parsedInventory: ReturnType<typeof parseClippInventoryText>;

    if (isClippHtmlBuffer(fileBuffer)) {
      parsedInventory = parseClippHtmlExport(fileBuffer);
    } else {
      const parser = new PDFParse({ data: fileBuffer });
      let rawText: string;
      try {
        rawText = (await parser.getText()).text;
      } finally {
        await parser.destroy();
      }
      parsedInventory = parseClippInventoryText(rawText);
    }

    const categories = await prisma.category.findMany({
      select: { id: true, name: true, slug: true, deletedAt: true },
    });

    // Pré-identifica quais itens já existem por Código de Barras -> SKU -> Slug para evitar gasto de IA nos itens cadastrados.
    const candidateBarcodes = [
      ...new Set(
        parsedInventory.items
          .map((item) => item.barcode?.trim())
          .filter((code): code is string => Boolean(code && gtinType(code))),
      ),
    ];
    const candidateSkus = [
      ...new Set(
        parsedInventory.items
          .map((item) => item.sku?.trim())
          .filter((sku): sku is string => Boolean(sku)),
      ),
    ];
    const candidateSlugs = [
      ...new Set(
        parsedInventory.items.map((item) =>
          catalogSlug(formatImportedProductNameAndPackaging(item.name).name),
        ),
      ),
    ];

    const [knownBarcodes, knownProducts] = await Promise.all([
      candidateBarcodes.length > 0
        ? prisma.productBarcode.findMany({
            where: { code: { in: candidateBarcodes } },
            select: { code: true },
          })
        : Promise.resolve([]),
      candidateSkus.length > 0 || candidateSlugs.length > 0
        ? prisma.product.findMany({
            where: {
              OR: [
                ...(candidateSkus.length > 0 ? [{ sku: { in: candidateSkus } }] : []),
                ...(candidateSlugs.length > 0
                  ? [{ slug: { in: candidateSlugs }, deletedAt: null }]
                  : []),
              ],
            },
            select: { sku: true, slug: true, deletedAt: true },
          })
        : Promise.resolve([]),
    ]);

    const knownBarcodeSet = new Set(knownBarcodes.map((b) => b.code));
    const knownSkuSet = new Set(knownProducts.map((p) => p.sku));
    const knownSlugSet = new Set(
      knownProducts.filter((p) => p.deletedAt === null).map((p) => p.slug),
    );

    const newItemsForAi = parsedInventory.items.filter((extracted) => {
      const code = extracted.barcode?.trim();
      if (code && knownBarcodeSet.has(code)) return false;
      if (extracted.sku && knownSkuSet.has(extracted.sku.trim())) return false;
      const pkgSlug = catalogSlug(formatImportedProductNameAndPackaging(extracted.name).name);
      if (knownSlugSet.has(pkgSlug)) return false;
      return true;
    });

    const enrichmentBySku =
      options?.skipAiEnrichment || newItemsForAi.length === 0
        ? new Map()
        : await enrichImportedProducts(
            newItemsForAi.map(({ sku, name }) => ({ sku, name })),
            categories.filter(({ deletedAt }) => deletedAt === null).map(({ name }) => name),
          );
    const categoriesByName = new Map<string, (typeof categories)[number]>();
    for (const category of categories) {
      const key = normalizedCatalogName(category.name);
      const current = categoriesByName.get(key);
      if (!current || (current.deletedAt && !category.deletedAt)) {
        categoriesByName.set(key, category);
      }
    }

    const relatorio = {
      criados: 0,
      atualizados: 0,
      semClassificacao: 0,
      enriquecimentosEnfileirados: 0,
      erros: parsedInventory.errors.length,
      detalhesErros: parsedInventory.errors.map((error) => ({
        item: { sku: error.sku, registro: error.record },
        motivo: error.reason,
      })) as { item: unknown; motivo: string }[],
    };

    for (const extracted of parsedInventory.items) {
      const enrichment = enrichmentBySku.get(extracted.sku);
      const researchedCategories =
        enrichment && enrichment.confidence !== 'low'
          ? [enrichment.primaryCategory, enrichment.subtypeCategory].filter(
              (value): value is string => Boolean(value),
            )
          : [];
      const effectiveCategories = normalizeProteinCategories({
        name: extracted.name,
        description: enrichment?.description ?? null,
        categories:
          researchedCategories.length > 0
            ? researchedCategories
            : extracted.categoryGroup
              ? [extracted.categoryGroup]
              : [],
      });
      if (effectiveCategories.length === 0) relatorio.semClassificacao++;
      const rawItem = {
        ...extracted,
        ...(enrichment?.description ? { description: enrichment.description } : {}),
        categories: effectiveCategories,
      };
      const parsed = pdfImportItemSchema.safeParse(rawItem);

      if (!parsed.success) {
        relatorio.erros++;
        relatorio.detalhesErros.push({
          item: rawItem,
          motivo: parsed.error.issues.map((i) => i.message).join('; '),
        });
        console.error(`Item inválido extraído do inventário:`, rawItem, parsed.error.issues);
        continue;
      }

      const item = parsed.data;
      const { name: packagedName } = formatImportedProductNameAndPackaging(item.name, {
        packaging: enrichment?.packaging ?? null,
        description: item.description ?? null,
      });
      const { name: formattedName, brand: formattedBrand } = ensureBrandInProductName(
        packagedName,
        enrichment?.brand ?? null,
      );
      const fiscalInferred = inferSimplesNacionalFiscal({
        name: formattedName,
        categoryName: item.categories[0] ?? null,
        description: item.description ?? null,
      });
      const { fiscalNote: _fiscalNote, ...fiscalDbFields } = {
        ...fiscalInferred,
        ...(item.fiscal?.ncm ? { ncm: item.fiscal.ncm } : {}),
        ...(item.fiscal?.cest !== undefined ? { cest: item.fiscal.cest } : {}),
        ...(item.fiscal?.cfop ? { cfop: item.fiscal.cfop } : {}),
        ...(item.fiscal?.csosn ? { csosn: item.fiscal.csosn } : {}),
        ...(item.fiscal?.pisCst ? { pisCst: item.fiscal.pisCst } : {}),
        ...(item.fiscal?.cofinsCst ? { cofinsCst: item.fiscal.cofinsCst } : {}),
        ...(item.fiscal?.origin !== undefined ? { origin: item.fiscal.origin } : {}),
        ...(item.fiscal?.taxableUnit ? { taxableUnit: item.fiscal.taxableUnit } : {}),
      };
      const fiscalClassification = deriveFiscalClassification(fiscalDbFields);
      const validBarcode =
        item.barcode && gtinType(item.barcode)
          ? { code: item.barcode, type: gtinType(item.barcode)! }
          : null;

      try {
        const packagedSlug = catalogSlug(packagedName);
        const slug = catalogSlug(formattedName);

        // Casamento prioritário: 1º Código de Barras -> 2º SKU -> 3º Slug/Nome
        const existingByBarcode = validBarcode
          ? await prisma.productBarcode.findUnique({
              where: { code: validBarcode.code },
              include: {
                product: {
                  include: { labelFacts: true, barcodes: { select: { code: true } } },
                },
              },
            })
          : null;
        const existingBySku = !existingByBarcode?.product
          ? await prisma.product.findUnique({
              where: { sku: item.sku },
              include: { labelFacts: true, barcodes: { select: { code: true } } },
            })
          : null;
        const existingProduct =
          existingByBarcode?.product ??
          existingBySku ??
          (await prisma.product.findFirst({
            where: {
              deletedAt: null,
              OR: [
                { slug: { in: [...new Set([slug, packagedSlug])] } },
                { name: { equals: formattedName, mode: 'insensitive' } },
                { name: { equals: packagedName, mode: 'insensitive' } },
              ],
            },
            include: { labelFacts: true, barcodes: { select: { code: true } } },
          }));

        const isProductActive = item.stock > 0;
        if (existingProduct) {
          const needsLabelSync =
            !existingProduct.labelFacts || existingProduct.labelFacts.status === 'PENDING';
          const existingUpdate = buildExistingProductImportUpdateData({
            existingStock: existingProduct.stock,
            existingIsActive: existingProduct.isActive,
            controlsBatch: existingProduct.controlsBatch,
            incomingStock: item.stock,
            incomingPrice: item.price,
            incomingCost: item.cost,
          });
          await prisma.$transaction(async (tx) => {
            const barcodeTaken = validBarcode
              ? await tx.productBarcode.findUnique({
                  where: { code: validBarcode.code },
                  select: { productId: true },
                })
              : null;
            await tx.product.update({
              where: { id: existingProduct.id },
              data: {
                ...existingUpdate.data,
                ...(validBarcode &&
                  !barcodeTaken && {
                    barcodes: {
                      create: {
                        code: validBarcode.code,
                        type: validBarcode.type,
                        isPrimary: existingProduct.barcodes.length === 0,
                      },
                    },
                  }),
                ...(!existingProduct.labelFacts && {
                  labelFacts: {
                    create: {
                      status: 'PENDING',
                      identityHash: productIdentityHash(existingProduct.name),
                    },
                  },
                }),
                updatedAt: new Date(),
              },
            });
            if (existingUpdate.stockChanged) {
              await tx.stockMovement.create({
                data: {
                  productId: existingProduct.id,
                  type: 'ADJUSTMENT',
                  quantity: Math.abs(item.stock - existingProduct.stock),
                  previousStock: existingProduct.stock,
                  newStock: item.stock,
                  reason: 'Balanço pela importação CLIPP',
                },
              });
            }
          });
          if (
            needsLabelSync &&
            (await this.enqueueLabelSync(
              existingProduct.id,
              existingProduct.name,
              existingProduct.labelFacts?.version ?? 1,
            ))
          ) {
            relatorio.enriquecimentosEnfileirados++;
          }
          if (isProductActive && !existingProduct.imageUrl) {
            await imageScraperQueue
              .add('scrape-image', {
                productId: existingProduct.id,
                productName: existingProduct.name,
                barcode: validBarcode?.code ?? existingProduct.barcodes[0]?.code ?? null,
              })
              .catch((error) =>
                console.error(`Erro ao enfileirar imagem de ${existingProduct.name}:`, error),
              );
          }
          relatorio.atualizados++;
        } else {
          const categoryConnectIds: { id: string }[] = [];

          for (const catName of item.categories) {
            const key = normalizedCatalogName(catName);
            if (!key || key === 'null' || key === 'undefined') continue;
            let category = categoriesByName.get(key);
            if (category?.deletedAt) {
              category = await prisma.category.update({
                where: { id: category.id },
                data: { deletedAt: null, isActive: true },
                select: { id: true, name: true, slug: true, deletedAt: true },
              });
              categoriesByName.set(key, category);
            }
            if (!category) {
              const baseSlug = catalogSlug(catName);
              let categorySlug = baseSlug;
              let suffix = 2;
              while (categories.some((existing) => existing.slug === categorySlug)) {
                categorySlug = `${baseSlug}-${suffix++}`;
              }
              category = await prisma.category.create({
                data: { name: catName.trim(), slug: categorySlug, isActive: true },
                select: { id: true, name: true, slug: true, deletedAt: true },
              });
              categories.push(category);
              categoriesByName.set(key, category);
            }
            categoryConnectIds.push({ id: category.id });
          }
          const newProduct = await prisma.$transaction(async (tx) => {
            const barcodeTaken = validBarcode
              ? await tx.productBarcode.findUnique({
                  where: { code: validBarcode.code },
                  select: { productId: true },
                })
              : null;
            const created = await tx.product.create({
              data: {
                sku: item.sku,
                name: formattedName,
                ...(formattedBrand ? { brand: formattedBrand } : {}),
                slug,
                price: item.price,
                description: item.description ?? null,
                ...(item.cost !== undefined && { cost_price: item.cost }),
                stock: item.stock,
                isActive: isProductActive,
                ...fiscalDbFields,
                ...fiscalClassification,
                ...(validBarcode &&
                  !barcodeTaken && {
                    barcodes: {
                      create: {
                        code: validBarcode.code,
                        type: validBarcode.type,
                        isPrimary: true,
                      },
                    },
                  }),
                labelFacts: {
                  create: {
                    status: 'PENDING',
                    identityHash: productIdentityHash(formattedName),
                  },
                },
                ...(categoryConnectIds.length > 0 && {
                  categories: { connect: categoryConnectIds },
                }),
              },
            });
            if (item.stock > 0) {
              await tx.stockMovement.create({
                data: {
                  productId: created.id,
                  type: 'INITIAL',
                  quantity: item.stock,
                  previousStock: 0,
                  newStock: item.stock,
                  reason: 'Estoque inicial pela importação CLIPP',
                },
              });
            }
            return created;
          });
          relatorio.criados++;

          if (await this.enqueueLabelSync(newProduct.id, newProduct.name, 1)) {
            relatorio.enriquecimentosEnfileirados++;
          }

          if (isProductActive) {
            await imageScraperQueue
              .add('scrape-image', {
                productId: newProduct.id,
                productName: newProduct.name,
                barcode: validBarcode?.code ?? null,
              })
              .catch((error) =>
                console.error(`Erro ao enfileirar imagem de ${newProduct.name}:`, error),
              );
          }
        }
      } catch (err) {
        console.error(`Erro ao importar ${item.name}:`, err);
        relatorio.erros++;
        relatorio.detalhesErros.push({
          item,
          motivo: err instanceof Error ? err.message : 'Erro desconhecido ao gravar no banco',
        });
      }
    }

    await this.clearCache();
    return relatorio;
  }
}
