import { prisma } from '../../../database/prisma.js';
import { deleteKeysByPattern, redis } from '../../../shared/redis/redis.js';
import crypto from 'crypto';
import { imageScraperQueue } from '../../../shared/worker/image-scraper.worker.js';
import { PDFParse } from 'pdf-parse';
import type { FiscalClassificationInput } from '../catalog.schemas.js';
import { pdfImportItemSchema } from '../catalog.schemas.js';
import { parseClippInventoryText } from './product-import.parser.js';
import { enrichImportedProducts } from './product-import.enrichment.js';
import { productIdentityHash } from '../productFacts/product-facts.identity.js';
import { enqueueProductLabelSync } from '../../../shared/worker/product-label.queue.js';
import { Prisma } from '@prisma/client';
import { AppError } from '../../../shared/errors/AppError.js';
import { gtinType, isUsableExpirationDate } from './stock.utils.js';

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

    // Garantia dupla: pega a variável que estiver preenchida
    const catsToConnect = category_ids || categoryIds;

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
    const product = await prisma.$transaction(
      async (tx) => {
        const created = await tx.product.create({
          data: {
            ...rest,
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
    const catsToConnect = category_ids || categoryIds;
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
      select: { name: true, stock: true, controlsBatch: true, labelFacts: true },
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
      const updated = await tx.product.update({
        where: { id },
        data: {
          ...rest,
          ...(fiscalFieldsChanged && {
            fiscalStatus: 'PENDING',
            fiscalProfile: null,
            fiscalSource: null,
            fiscalConfidence: null,
            fiscalRuleVersion: null,
            fiscalBlockedReason: null,
            fiscalReviewedAt: null,
            fiscalReviewedById: null,
          }),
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

  async importFromPDF(pdfBuffer: Buffer) {
    const parser = new PDFParse({ data: pdfBuffer });
    let rawText: string;
    try {
      rawText = (await parser.getText()).text;
    } finally {
      await parser.destroy();
    }

    const parsedPdf = parseClippInventoryText(rawText);
    const categories = await prisma.category.findMany({
      select: { id: true, name: true, slug: true, deletedAt: true },
    });
    const enrichmentBySku = await enrichImportedProducts(
      parsedPdf.items.map(({ sku, name }) => ({ sku, name })),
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
      erros: parsedPdf.errors.length,
      detalhesErros: parsedPdf.errors.map((error) => ({
        item: { sku: error.sku, registro: error.record },
        motivo: error.reason,
      })) as { item: unknown; motivo: string }[],
    };

    for (const extracted of parsedPdf.items) {
      const enrichment = enrichmentBySku.get(extracted.sku);
      const researchedCategories =
        enrichment && enrichment.confidence !== 'low'
          ? [enrichment.primaryCategory, enrichment.subtypeCategory].filter(
              (value): value is string => Boolean(value),
            )
          : [];
      if (researchedCategories.length === 0) relatorio.semClassificacao++;
      const rawItem = {
        ...extracted,
        ...(enrichment?.description ? { description: enrichment.description } : {}),
        categories: [...new Set(researchedCategories)],
      };
      const parsed = pdfImportItemSchema.safeParse(rawItem);

      if (!parsed.success) {
        relatorio.erros++;
        relatorio.detalhesErros.push({
          item: rawItem,
          motivo: parsed.error.issues.map((i) => i.message).join('; '),
        });
        console.error(`Item inválido extraído do PDF:`, rawItem, parsed.error.issues);
        continue;
      }

      const item = parsed.data;

      try {
        const slug = catalogSlug(item.name);
        const categoryConnectIds: { id: string }[] = [];

        for (const catName of item.categories) {
          const key = normalizedCatalogName(catName);
          if (!key) continue;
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

        const existingBySku = await prisma.product.findUnique({
          where: { sku: item.sku },
          include: { labelFacts: true },
        });
        const existingProduct =
          existingBySku ??
          (await prisma.product.findFirst({
            where: {
              deletedAt: null,
              OR: [{ slug }, { name: { equals: item.name, mode: 'insensitive' } }],
            },
            include: { labelFacts: true },
          }));

        const isProductActive = item.stock > 0;
        if (existingProduct) {
          const needsLabelSync =
            !existingProduct.labelFacts || existingProduct.labelFacts.status === 'PENDING';
          await prisma.$transaction(async (tx) => {
            const canReconcileStock = !existingProduct.controlsBatch;
            await tx.product.update({
              where: { id: existingProduct.id },
              data: {
                sku: item.sku,
                ...(canReconcileStock && { stock: item.stock }),
                isActive: canReconcileStock ? isProductActive : existingProduct.isActive,
                deletedAt: null,
                price: item.price,
                ...(item.description !== undefined && { description: item.description }),
                ...(item.cost !== undefined && { cost_price: item.cost }),
                ...(categoryConnectIds.length > 0 && { categories: { set: categoryConnectIds } }),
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
            if (canReconcileStock && existingProduct.stock !== item.stock) {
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
          relatorio.atualizados++;
        } else {
          const newProduct = await prisma.$transaction(async (tx) => {
            const created = await tx.product.create({
              data: {
                sku: item.sku,
                name: item.name,
                slug,
                price: item.price,
                description: item.description ?? null,
                ...(item.cost !== undefined && { cost_price: item.cost }),
                stock: item.stock,
                isActive: isProductActive,
                labelFacts: {
                  create: {
                    status: 'PENDING',
                    identityHash: productIdentityHash(item.name),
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
              .add('scrape-image', { productId: newProduct.id, productName: newProduct.name })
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
