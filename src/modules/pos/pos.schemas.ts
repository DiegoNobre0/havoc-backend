import z from 'zod';

const moneySchema = z
  .number()
  .finite()
  .refine((value) => /^\d+(?:\.\d{1,2})?$/.test(String(value)), 'Use no máximo 2 casas decimais.');

export const sessionIdParamSchema = z.object({ id: z.string().uuid() });

export const sessionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const openSessionSchema = z.object({
  openingBalance: moneySchema.min(0),
  notes: z.string().trim().max(1000).optional(),
});

export const cashMovementSchema = z.object({
  amount: moneySchema.gt(0),
  description: z.string().trim().min(1).max(500),
});

export const closeSessionSchema = z.object({
  countedBalance: moneySchema.min(0),
  notes: z.string().trim().max(1000).optional(),
});

const saleItemSchema = z.object({
  type: z.enum(['product', 'kit']),
  id: z.string().uuid(),
  quantity: z.number().int().min(1),
});

const posPaymentSchema = z.object({
  method: z.enum(['CASH', 'PIX', 'DEBIT_CARD', 'CREDIT_CARD']),
  amount: moneySchema.gt(0),
  amountTendered: moneySchema.gt(0).optional(),
  installments: z.number().int().min(1).max(24).optional(),
  authorizationCode: z.string().trim().min(1).max(100).optional(),
});

export const createSaleSchema = z.object({
  customer: z
    .object({
      name: z.string().trim().min(1).max(150).optional(),
      cpf: z.string().trim().min(1).max(20).optional(),
      phone: z.string().trim().max(30).optional(),
    })
    .optional(),
  items: z.array(saleItemSchema).min(1),
  discount: moneySchema.min(0).optional(),
  notes: z.string().trim().max(1000).optional(),
  payments: z.array(posPaymentSchema).min(1).max(10),
});

export type OpenSessionBody = z.infer<typeof openSessionSchema>;
export type CashMovementBody = z.infer<typeof cashMovementSchema>;
export type CloseSessionBody = z.infer<typeof closeSessionSchema>;
export type CreateSaleBody = z.infer<typeof createSaleSchema>;
