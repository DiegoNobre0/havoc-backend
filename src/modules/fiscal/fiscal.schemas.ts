import { FiscalDocumentStatus, FiscalEnvironment } from '@prisma/client';
import { z } from 'zod';

const isoDate = z.string().datetime({ offset: true });

const fiscalDateRangeSchema = z
  .object({
    environment: z.nativeEnum(FiscalEnvironment).optional(),
    startDate: isoDate.optional(),
    endDate: isoDate.optional(),
  })
  .refine(
    ({ startDate, endDate }) => !startDate || !endDate || new Date(startDate) <= new Date(endDate),
    { message: 'A data inicial deve ser anterior ou igual à data final.', path: ['endDate'] },
  );

export const fiscalDocumentsQuerySchema = fiscalDateRangeSchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).max(200).optional(),
  status: z.nativeEnum(FiscalDocumentStatus).optional(),
});

export const fiscalSummaryQuerySchema = fiscalDateRangeSchema;

export type FiscalDocumentsQuery = z.infer<typeof fiscalDocumentsQuerySchema>;
export type FiscalSummaryQuery = z.infer<typeof fiscalSummaryQuerySchema>;
