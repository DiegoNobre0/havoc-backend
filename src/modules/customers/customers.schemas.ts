import { z } from 'zod';

export const listCustomersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().optional(),
});

export const lookupCustomerQuerySchema = z.object({
  phone: z.string().trim().optional(),
  cpf: z.string().trim().optional(),
  query: z.string().trim().optional(),
});

export const customerIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const optionalTrimmedString = z
  .string()
  .trim()
  .optional()
  .nullable()
  .transform((value) => (value && value.length > 0 ? value : null));

export const createCustomerSchema = z.object({
  name: z.string().trim().min(2).max(160),
  phone: optionalTrimmedString,
  cpf: optionalTrimmedString,
  email: z
    .union([z.string().trim().email(), z.literal(''), z.null()])
    .optional()
    .transform((value) => (value && value.length > 0 ? value : null)),
  street: optionalTrimmedString,
  number: optionalTrimmedString,
  complement: optionalTrimmedString,
  neighborhood: optionalTrimmedString,
  city: optionalTrimmedString,
  state: z
    .string()
    .trim()
    .max(2)
    .optional()
    .nullable()
    .transform((value) => (value && value.length > 0 ? value.toUpperCase() : null)),
  reference: optionalTrimmedString,
  notes: optionalTrimmedString,
});

export const updateCustomerSchema = createCustomerSchema.partial();

export type ListCustomersQuery = z.infer<typeof listCustomersQuerySchema>;
export type LookupCustomerQuery = z.infer<typeof lookupCustomerQuerySchema>;
export type CustomerIdParams = z.infer<typeof customerIdParamsSchema>;
export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;
export type UpdateCustomerInput = z.infer<typeof updateCustomerSchema>;
