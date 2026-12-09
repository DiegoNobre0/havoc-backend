import z from 'zod';

export const createExchangeSchema = z.object({
  orderId: z.string().uuid(),
  reason: z.string().trim().min(3, 'Informe o motivo da troca.').max(300),
  returnedItems: z
    .array(
      z.object({
        orderItemId: z.string().uuid(),
        quantity: z.coerce.number().int().min(1),
        condition: z.enum(['RESALE', 'DAMAGED']).default('RESALE'),
      }),
    )
    .min(1, 'Selecione ao menos um item para devolução.'),
  replacementItems: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.coerce.number().int().min(1),
      }),
    )
    .default([]),
  refundMode: z.enum(['STORE_CREDIT', 'CASH_REFUND']).default('STORE_CREDIT'),
  paymentMethod: z.enum(['CASH', 'PIX', 'DEBIT_CARD', 'CREDIT_CARD']).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const lookupOrderQuerySchema = z.object({
  q: z.string().trim().min(2).max(80),
});

export const listExchangesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().optional(),
});

export type CreateExchangeBody = z.infer<typeof createExchangeSchema>;
export type LookupOrderQuery = z.infer<typeof lookupOrderQuerySchema>;
export type ListExchangesQuery = z.infer<typeof listExchangesQuerySchema>;
