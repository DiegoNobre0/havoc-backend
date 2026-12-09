import fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import multipart from '@fastify/multipart';

import {
  serializerCompiler,
  validatorCompiler,
  jsonSchemaTransform,
} from 'fastify-type-provider-zod';
import { errorHandler } from './shared/middlewares/error.middleware.js';
import { logger } from './shared/logger.js';
import jwt from '@fastify/jwt';
import { env } from './env/index.js';
import { resolveCorsOrigin } from './shared/cors.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { usersRoutes } from './modules/users/users.routes.js';
import { dashboardRoutes } from './modules/dashboard/dashboard.routes.js';
import { catalogRoutes } from './modules/catalog/catalog.routes.js';
import { whatsappWebhookRoutes } from './modules/whatsappWebhook/whatsAppWebhook.routes.js';
import { chatbotRoutes } from './modules/chatbot/chatbot.routes.js';
import { shippingRoutes } from './modules/shipping/shipping.routes.js';
import { paymentsRoutes } from './modules/payments/payments.routes.js';
import { redis } from './shared/redis/redis.js';
import { orderRoutes } from './modules/orders/orders.routes.js';
import { storefrontRoutes } from './modules/storefront/storefront.routes.js';
import { storefrontConsultantRoutes } from './modules/storefrontConsultant/storefrontConsultant.routes.js';
import { posRoutes } from './modules/pos/pos.routes.js';
import { fiscalRoutes } from './modules/fiscal/fiscal.routes.js';
import { customersRoutes } from './modules/customers/customers.routes.js';
import { paymentFeesRoutes } from './modules/payment-fees/payment-fees.routes.js';
import { exchangesRoutes } from './modules/exchanges/exchanges.routes.js';
import { prisma } from './database/prisma.js';
import { fiscalReconciliationWorker } from './shared/worker/fiscal-reconciliation.worker.js';
import { fiscalWorkerOperationalStatus, promiseWithTimeout } from './shared/health.js';

export const app = fastify({
  loggerInstance: logger,
});

app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);

app.setErrorHandler(errorHandler);

app.register(rateLimit, {
  max: 100, // Limite global padrão: 100 requisições
  timeWindow: '1 minute', // a cada 1 minuto por IP
  redis: redis, // Salva a contagem no seu Redis!
  errorResponseBuilder: function (request, context) {
    return {
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Calma lá! Você atingiu o limite de requisições. Tente novamente em ${context.after}.`,
    };
  },
});

// Segurança base
app.register(helmet);
app.register(cors, {
  origin: resolveCorsOrigin({
    nodeEnv: env.NODE_ENV,
    corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
    storefrontUrl: env.STOREFRONT_URL,
  }),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'], // 👈 O PATCH e OPTIONS precisam estar aqui!
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Consultant-Token'],
});
app.register(jwt, {
  secret: env.JWT_SECRET,
});

// Configuração do Swagger / OpenAPI
app.register(swagger, {
  openapi: {
    info: {
      title: 'Havoc Suplementos API',
      description: 'Documentação completa da API do backend.',
      version: '1.0.0',
    },
    // Adicione este bloco:
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  },
  transform: jsonSchemaTransform,
});
app.register(swaggerUi, {
  routePrefix: '/docs',
});

app.register(multipart);

function livenessPayload() {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memoryUsage: process.memoryUsage(),
  };
}

app.get('/health', { config: { rateLimit: false } }, async (_request, reply) => {
  return reply.status(200).send(livenessPayload());
});

app.get('/livez', { config: { rateLimit: false } }, async (_request, reply) => {
  return reply.status(200).send(livenessPayload());
});

app.get('/readyz', { config: { rateLimit: false } }, async (_request, reply) => {
  let databaseReady: boolean;
  try {
    await promiseWithTimeout(prisma.$queryRaw`SELECT 1`, 2_000);
    databaseReady = true;
  } catch {
    databaseReady = false;
  }

  const worker = fiscalReconciliationWorker.snapshot();
  const workerStatus = fiscalWorkerOperationalStatus(worker);
  const ready = databaseReady && workerStatus.ready;

  return reply.status(ready ? 200 : 503).send({
    status: ready ? 'ok' : 'unavailable',
    timestamp: new Date().toISOString(),
    checks: {
      database: databaseReady ? 'ok' : 'unavailable',
      fiscalReconciliation: {
        status: workerStatus.status,
        ...worker,
      },
    },
  });
});

app.register(usersRoutes, { prefix: '/users' });
app.register(authRoutes, { prefix: '/auth' });
app.register(dashboardRoutes, { prefix: '/dashboard' });
app.register(catalogRoutes, { prefix: '/catalog' });
app.register(whatsappWebhookRoutes, { prefix: '/webhook/whatsapp' });
app.register(chatbotRoutes, { prefix: '/chatbot' });
app.register(shippingRoutes, { prefix: '/shipping' });
app.register(paymentsRoutes, { prefix: '/payments' });
app.register(orderRoutes, { prefix: '/orders' });
app.register(storefrontRoutes, { prefix: '/storefront' });
app.register(storefrontConsultantRoutes, { prefix: '/storefront/consultant' });
app.register(posRoutes, { prefix: '/pos' });
app.register(fiscalRoutes, { prefix: '/fiscal' });
app.register(customersRoutes, { prefix: '/customers' });
app.register(paymentFeesRoutes, { prefix: '/payment-fees' });
app.register(exchangesRoutes, { prefix: '/exchanges' });
