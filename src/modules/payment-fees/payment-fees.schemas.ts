import z from 'zod';

export const paymentFeeRuleInputSchema = z.object({
  channel: z.enum(['POS', 'STOREFRONT']).default('POS'),
  method: z.enum(['CASH', 'PIX', 'DEBIT_CARD', 'CREDIT_CARD']),
  installments: z.coerce.number().int().min(1).max(24).default(1),
  feePercent: z.coerce.number().finite().min(0).max(100),
  fixedFee: z.coerce.number().finite().min(0).max(1000).default(0),
  label: z.string().trim().max(100).optional().nullable(),
  isActive: z.boolean().default(true),
});

export const bulkUpsertPaymentFeesSchema = z.object({
  rules: z.array(paymentFeeRuleInputSchema).min(1).max(100),
});

export const listPaymentFeesQuerySchema = z.object({
  channel: z.enum(['POS', 'STOREFRONT']).optional(),
});

export const paymentFeeIdParamSchema = z.object({
  id: z.string().uuid(),
});

export type PaymentFeeRuleInput = z.infer<typeof paymentFeeRuleInputSchema>;
export type BulkUpsertPaymentFeesBody = z.infer<typeof bulkUpsertPaymentFeesSchema>;
export type ListPaymentFeesQuery = z.infer<typeof listPaymentFeesQuerySchema>;
