import { z } from 'zod';
import 'dotenv/config';

const booleanString = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.enum(['true', 'false']).transform((value) => value === 'true'),
);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['dev', 'test', 'production']).default('dev'),
    PORT: z.coerce.number().default(3333),
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    JWT_SECRET: z.string().min(16),
    API_PUBLIC_URL: z.string().url().optional(),
    STOREFRONT_URL: z.string().url().optional(),
    MERCADO_PAGO_ACCESS_TOKEN: z.string().min(20).optional(),
    MERCADO_PAGO_WEBHOOK_SECRET: z.string().min(16).optional(),
    META_ACCESS_TOKEN: z.string().min(20).optional(),
    META_PHONE_ID: z.string().trim().min(1).optional(),
    META_APP_SECRET: z.string().trim().min(1).optional(),
    WHATSAPP_VERIFY_TOKEN: z.string().trim().min(1).optional(),
    CORS_ALLOWED_ORIGINS: z.string().trim().optional(),
    PRINT_BOT_TOKEN: z.string().trim().min(16).optional(),
    SERPER_API_KEY: z.string().trim().min(1).optional(),
    OPENAI_API_KEY: z.string().trim().min(1).optional(),
    OPENAI_PRODUCT_FACTS_MODEL: z.string().trim().min(1).optional(),
    FISCAL_API_URL: z.string().url().optional(),
    FISCAL_API_TOKEN: z.string().min(16).optional(),
    FISCAL_EMISSION_ENABLED: booleanString.default(false),
    DFE_SYNC_ENABLED: booleanString.default(false),
    FISCAL_RECONCILIATION_ENABLED: booleanString.default(false),
    FISCAL_RECONCILIATION_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
    FISCAL_RECONCILIATION_BATCH_SIZE: z.coerce.number().int().positive().max(100).default(20),
    FISCAL_RECONCILIATION_MIN_AGE_MS: z.coerce.number().int().nonnegative().default(120_000),
    FISCAL_RECONCILIATION_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(60_000),
    FISCAL_RECONCILIATION_BACKOFF_MAX_MS: z.coerce.number().int().positive().default(3_600_000),
    FISCAL_RECONCILIATION_LEASE_MS: z.coerce.number().int().min(120_000).default(120_000),
  })
  .superRefine((values, context) => {
    if (
      values.FISCAL_RECONCILIATION_BACKOFF_BASE_MS > values.FISCAL_RECONCILIATION_BACKOFF_MAX_MS
    ) {
      context.addIssue({
        code: 'custom',
        path: ['FISCAL_RECONCILIATION_BACKOFF_BASE_MS'],
        message: 'FISCAL_RECONCILIATION_BACKOFF_BASE_MS deve ser menor ou igual ao teto.',
      });
    }
    if (values.NODE_ENV !== 'production') return;
    if (values.FISCAL_API_URL && new URL(values.FISCAL_API_URL).protocol !== 'https:') {
      context.addIssue({
        code: 'custom',
        path: ['FISCAL_API_URL'],
        message: 'FISCAL_API_URL deve usar HTTPS em produção.',
      });
    }
    for (const key of [
      'API_PUBLIC_URL',
      'STOREFRONT_URL',
      'MERCADO_PAGO_ACCESS_TOKEN',
      'MERCADO_PAGO_WEBHOOK_SECRET',
      'META_ACCESS_TOKEN',
      'META_PHONE_ID',
      'META_APP_SECRET',
      'WHATSAPP_VERIFY_TOKEN',
      'SERPER_API_KEY',
      'OPENAI_API_KEY',
      'FISCAL_API_URL',
      'FISCAL_API_TOKEN',
    ] as const) {
      if (!values[key]) {
        context.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} é obrigatório em produção.`,
        });
      }
    }
  });

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Configuração de ambiente inválida:', _env.error.format());
  throw new Error('Configuração de ambiente inválida.');
}

export const env = _env.data;
