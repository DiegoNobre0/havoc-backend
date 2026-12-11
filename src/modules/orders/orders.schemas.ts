import z from 'zod';

// Enum do Prisma espelhado no Zod para validação
const OrderStatusEnum = z.enum([
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'REFUNDED',
]);

export const orderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const orderQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(10),
  deliveryAddress: z.string().optional(), // Para buscar por endereço de entrega
  search: z.string().optional(), // Para buscar por código (HAV-1234) ou telefone
  status: OrderStatusEnum.optional(),
});

export const updateOrderStatusSchema = z.object({
  status: OrderStatusEnum,
  note: z.string().optional(), // Nota opcional para ficar no histórico (ex: "Entregue ao porteiro")
});

export const soldProductsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  view: z.enum(['items', 'products']).default('items'),
  search: z.string().trim().max(150).optional(),
  channel: z.enum(['POS', 'STOREFRONT']).optional(),
  deliveryMethod: z.enum(['PICKUP', 'DELIVERY']).optional(),
  paymentMethod: z.enum(['CASH', 'PIX', 'DEBIT_CARD', 'CREDIT_CARD']).optional(),
  status: z
    .enum([
      'VALID',
      'ALL',
      'PENDING',
      'CONFIRMED',
      'PROCESSING',
      'SHIPPED',
      'DELIVERED',
      'CANCELLED',
      'REFUNDED',
    ])
    .default('VALID'),
  sellerId: z.string().uuid().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

export type SoldProductsQuery = z.infer<typeof soldProductsQuerySchema>;
