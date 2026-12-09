import { z } from 'zod';
import {
  editableProductFactsSchema,
  manufacturerDomainSchema,
  manufacturerSourceUrlSchema,
} from './productFacts/product-facts.schemas.js';
import {
  isUsableExpirationDate,
  isValidGtin,
  normalizeOptionalCode,
  stockOperationQuantityIsValid,
} from './products/stock.utils.js';

// Parametros comuns
export const idParamSchema = z.object({
  id: z.string().uuid(),
});

// ==========================================
// SCHEMAS DE CATEGORIA
// ==========================================
export const createCategorySchema = z.object({
  name: z.string().min(2, 'Nome deve ter pelo menos 2 caracteres'),
  slug: z.string().min(2, 'Slug inválido'),
  description: z.string().optional(),
});

export const updateCategorySchema = createCategorySchema.partial();

// ==========================================
// SCHEMAS DE PRODUTO
// ==========================================
export const productQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(2000).default(2000),
  search: z.string().optional(),
  categoryId: z.string().uuid().optional(),
  isActive: z.enum(['true', 'false']).optional(),
  lowStock: z.enum(['true', 'false']).optional(),
});

const optionalNormalizedString = (max: number) =>
  z.preprocess(normalizeOptionalCode, z.string().max(max).optional());

const optionalFiscalCode = (length: number, label: string) =>
  z.preprocess(
    normalizeOptionalCode,
    z
      .string()
      .regex(new RegExp(`^\\d{${length}}$`), `${label} deve conter ${length} dígitos.`)
      .optional(),
  );

const fiscalProductFields = {
  ncm: optionalFiscalCode(8, 'NCM'),
  cest: optionalFiscalCode(7, 'CEST'),
  cfop: optionalFiscalCode(4, 'CFOP'),
  origin: z.number().int().min(0).max(8).optional(),
  csosn: optionalFiscalCode(3, 'CSOSN'),
  pisCst: optionalFiscalCode(2, 'CST do PIS'),
  cofinsCst: optionalFiscalCode(2, 'CST da COFINS'),
  taxableUnit: z.preprocess(
    normalizeOptionalCode,
    z
      .string()
      .trim()
      .min(1)
      .max(6)
      .transform((value) => value.toUpperCase())
      .optional(),
  ),
};

const barcodesSchema = z
  .preprocess(
    (value) =>
      Array.isArray(value)
        ? value.map(normalizeOptionalCode).filter((code) => code !== undefined)
        : value,
    z.array(z.string().refine(isValidGtin, 'Código de barras inválido.')).max(20),
  )
  .superRefine((barcodes, context) => {
    if (new Set(barcodes).size !== barcodes.length) {
      context.addIssue({ code: 'custom', message: 'Códigos de barras não podem ser repetidos.' });
    }
  });

// Schema do PAYLOAD CRU vindo do Angular (product-form)
export const createProductSchema = z
  .object({
    name: z.string().min(2),
    slug: z.string(),
    description: z.string().optional(),
    brand: optionalNormalizedString(120),
    sizeLabel: optionalNormalizedString(80),
    flavor: optionalNormalizedString(80),
    unit: z.string().default('UN'),
    price: z.number().positive('O preço deve ser maior que zero'),
    compareAtPrice: z.number().positive().nullable().optional(),
    cost_price: z.number().min(0).optional(),
    price_wholesale: z.number().min(0).optional(),
    stock_qty: z.number().int().min(0),
    stock_min: z.number().int().min(0).default(0),
    sku: optionalNormalizedString(100),
    barcodes: barcodesSchema.default([]),
    controlsBatch: z.boolean().default(false),
    initialBatchCode: optionalNormalizedString(100),
    initialBatchExpirationDate: z.coerce.date().optional(),
    ...fiscalProductFields,
    category_ids: z.array(z.string().uuid()).default([]),
    suggestedCategoryName: optionalNormalizedString(120),
    isActive: z.boolean().default(true),
    imageUrl: z.string().url().optional(),
    manufacturer: z.string().trim().min(2).optional(),
    manufacturerDomain: manufacturerDomainSchema.optional(),
    labelSourceUrl: manufacturerSourceUrlSchema.optional(),
    labelSourceTitle: optionalNormalizedString(255),
    labelFacts: editableProductFactsSchema.optional(),
  })
  .superRefine((data, context) => {
    if (data.controlsBatch && data.stock_qty > 0) {
      if (!data.initialBatchCode) {
        context.addIssue({
          code: 'custom',
          path: ['initialBatchCode'],
          message: 'Lote inicial é obrigatório para produto com controle de lote.',
        });
      }
      if (!data.initialBatchExpirationDate) {
        context.addIssue({
          code: 'custom',
          path: ['initialBatchExpirationDate'],
          message: 'Validade do lote inicial é obrigatória.',
        });
      } else if (!isUsableExpirationDate(data.initialBatchExpirationDate)) {
        context.addIssue({
          code: 'custom',
          path: ['initialBatchExpirationDate'],
          message: 'A validade do lote inicial deve estar no futuro.',
        });
      }
    }
  });

export const updateProductSchema = z.object({
  name: z.string().min(2).optional(),
  slug: z.string().optional(),
  description: z.string().optional(),
  brand: optionalNormalizedString(120).nullable(),
  sizeLabel: optionalNormalizedString(80).nullable(),
  flavor: optionalNormalizedString(80).nullable(),
  unit: z.string().optional(),
  price: z.number().positive('O preço deve ser maior que zero').optional(),
  compareAtPrice: z.number().positive().nullable().optional(),
  cost_price: z.number().min(0).optional(),
  price_wholesale: z.number().min(0).optional(),
  stock_qty: z.number().int().min(0).optional(),
  stock_min: z.number().int().min(0).optional(),
  sku: optionalNormalizedString(100),
  barcodes: barcodesSchema.optional(),
  controlsBatch: z.boolean().optional(),
  ...fiscalProductFields,
  category_ids: z.array(z.string().uuid()).optional(),
  suggestedCategoryName: optionalNormalizedString(120),
  imageUrl: z.string().url().optional(),
  isActive: z.boolean().optional(),
  manufacturer: z.string().trim().min(2).optional(),
  manufacturerDomain: manufacturerDomainSchema.optional(),
  labelSourceUrl: manufacturerSourceUrlSchema.optional(),
  labelSourceTitle: optionalNormalizedString(255),
  labelFacts: editableProductFactsSchema.optional(),
});

export const lookupBarcodeSchema = z.object({
  code: z
    .string()
    .trim()
    .transform((value) => value.replace(/\s+/g, ''))
    .refine(isValidGtin, 'Código de barras inválido.'),
});

export const fiscalClassificationSchema = z
  .object({
    status: z.enum(['PENDING', 'SUGGESTED', 'CONFIRMED', 'BLOCKED']),
    profile: z.enum(['CSOSN_102', 'CSOSN_400', 'CSOSN_500']).optional(),
    ncm: optionalFiscalCode(8, 'NCM'),
    cest: optionalFiscalCode(7, 'CEST'),
    cfop: optionalFiscalCode(4, 'CFOP'),
    origin: z.number().int().min(0).max(8).optional(),
    pisCst: optionalFiscalCode(2, 'CST do PIS'),
    cofinsCst: optionalFiscalCode(2, 'CST da COFINS'),
    taxableUnit: fiscalProductFields.taxableUnit,
    source: optionalNormalizedString(100),
    confidence: z.number().min(0).max(1).optional(),
    ruleVersion: optionalNormalizedString(100),
    blockedReason: optionalNormalizedString(500),
  })
  .superRefine((data, context) => {
    if (data.status === 'BLOCKED' && !data.blockedReason) {
      context.addIssue({
        code: 'custom',
        path: ['blockedReason'],
        message: 'Informe o motivo do bloqueio fiscal.',
      });
    }
    if (!['SUGGESTED', 'CONFIRMED'].includes(data.status)) return;

    const required = [
      ['profile', data.profile],
      ['ncm', data.ncm],
      ['cfop', data.cfop],
      ['origin', data.origin],
      ['pisCst', data.pisCst],
      ['cofinsCst', data.cofinsCst],
      ['taxableUnit', data.taxableUnit],
    ] as const;
    for (const [path, value] of required) {
      if (value === undefined) {
        context.addIssue({ code: 'custom', path: [path], message: 'Campo fiscal obrigatório.' });
      }
    }
    if (data.profile === 'CSOSN_500' && !data.cest) {
      context.addIssue({
        code: 'custom',
        path: ['cest'],
        message: 'CEST é obrigatório para o perfil CSOSN 500.',
      });
    }
  });

export type FiscalClassificationInput = z.infer<typeof fiscalClassificationSchema>;

export const resolveProductParamSchema = z.object({
  code: z.string().trim().min(1).max(100),
});

export const stockMovementSchema = z
  .object({
    operation: z.enum(['IN', 'OUT', 'ADJUST']),
    quantity: z.number().int().min(0),
    reason: optionalNormalizedString(500),
    batchCode: optionalNormalizedString(100),
    expirationDate: z.coerce.date().optional(),
    unitCost: z.number().min(0).optional(),
  })
  .superRefine((data, context) => {
    if (!stockOperationQuantityIsValid(data.operation, data.quantity)) {
      context.addIssue({
        code: 'custom',
        path: ['quantity'],
        message: 'Quantidade deve ser ao menos 1 para entrada ou saída.',
      });
    }
  });

export const stockMovementQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(20),
});

export const batchQuerySchema = z.object({
  expiringDays: z.coerce.number().int().min(0).max(3650).optional(),
});

export const stockSummaryQuerySchema = z.object({
  expiringDays: z.coerce.number().int().min(0).max(3650).default(30),
});

// ==========================================
// SCHEMA DO ITEM EXTRAÍDO DO PDF PELA IA
// ==========================================
// Formato solto que vem do GPT-4o-mini (IAService.extractProductsFromPDF).
// Mais tolerante que o createProductSchema: aqui a gente normaliza/coage
// em vez de rejeitar de cara, porque o texto do PDF é ruidoso.
export const pdfImportItemSchema = z.object({
  sku: z.string().trim().min(1),
  name: z.string().trim().min(2),
  barcode: z.string().trim().optional(),
  categoryGroup: z.string().trim().optional(),
  unit: z.string().trim().optional(),
  description: z.string().trim().min(10).optional(),
  price: z.number().positive(),
  cost: z.number().nonnegative().optional(),
  stock: z.number().int().nonnegative(),
  categories: z.array(z.string().trim().min(2)).default([]),
  fiscal: z
    .object({
      ncm: z.string().trim().optional(),
      cest: z.string().trim().nullable().optional(),
      cfop: z.string().trim().optional(),
      csosn: z.enum(['102', '400', '500']).optional(),
      pisCst: z.enum(['49', '99']).optional(),
      cofinsCst: z.enum(['49', '99']).optional(),
      origin: z.number().int().min(0).max(8).optional(),
      taxableUnit: z.string().trim().optional(),
    })
    .optional(),
});

export type PdfImportItem = z.infer<typeof pdfImportItemSchema>;

// ==========================================
// SCHEMAS DE KITS
// ==========================================
export const createKitSchema = z.object({
  name: z.string().min(2),
  slug: z.string(),
  description: z.string().optional(),
  discountType: z.enum(['PERCENTAGE', 'FIXED']),
  discountValue: z.number().min(0).optional().default(0),
  productItems: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1),
      }),
    )
    .min(1, 'O kit precisa ter pelo menos 1 produto'),
});

export const kitQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(2000).default(2000),
  search: z.string().optional(),
  categoryId: z.string().uuid().optional(),
});

export const updateKitSchema = createKitSchema.partial();
