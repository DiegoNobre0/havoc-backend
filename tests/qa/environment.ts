// Ambiente local exclusivo de QA. Não carrega credenciais ou integrações do .env principal.
process.env.DOTENV_CONFIG_PATH = 'tests/qa/.env.disabled';
process.env.NODE_ENV = 'test';
process.env.PORT = '3334';
process.env.DATABASE_URL = 'postgresql://havoc_test:havoc_test@127.0.0.1:55433/havoc_test?schema=public';
process.env.REDIS_URL = 'redis://127.0.0.1:56380';
process.env.JWT_SECRET = 'havoc-local-qa-only-secret-2026';
process.env.STOREFRONT_URL = 'http://localhost:4201';
process.env.API_PUBLIC_URL = 'http://localhost:3334';
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:4201,http://127.0.0.1:4201';
process.env.FISCAL_EMISSION_ENABLED = 'false';
process.env.DFE_SYNC_ENABLED = 'false';
process.env.FISCAL_RECONCILIATION_ENABLED = 'false';
for (const key of [
  'MERCADO_PAGO_ACCESS_TOKEN', 'MERCADO_PAGO_WEBHOOK_SECRET', 'META_ACCESS_TOKEN',
  'META_PHONE_ID', 'META_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'PRINT_BOT_TOKEN',
  'SERPER_API_KEY', 'OPENAI_API_KEY', 'FISCAL_API_URL', 'FISCAL_API_TOKEN',
]) delete process.env[key];
