import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { DashboardController } from './dashboard.controller.js';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import {
  dashboardQuerySchema,
  paginationQuerySchema,
  topProductsQuerySchema,
} from './dashboard.schema.js';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';

const dashboardController = new DashboardController();

export async function dashboardRoutes(app: FastifyInstance) {
  // O app.addHook garante que todas as rotas de dashboard exijam o Token JWT e permissão ADMIN!
  app.addHook('onRequest', verifyJwt);
  app.addHook('preHandler', authorizeRoles(['ADMIN']));

  app.withTypeProvider<ZodTypeProvider>().get(
    '/summary',
    {
      schema: { tags: ['Dashboard'], summary: 'Retorna KPIs gerais (Cache via Redis)' },
    },
    dashboardController.summary,
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    '/sales-report',
    {
      schema: {
        tags: ['Dashboard'],
        summary: 'Retorna dados do gráfico de faturamento',
        querystring: dashboardQuerySchema,
      },
    },
    dashboardController.salesReport,
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    '/recent-orders',
    {
      schema: {
        tags: ['Dashboard'],
        summary: 'Lista histórico de pedidos com paginação',
        querystring: paginationQuerySchema,
      },
    },
    dashboardController.recentOrders,
  );

  app.withTypeProvider<ZodTypeProvider>().get(
    '/top-products',
    {
      schema: {
        tags: ['Dashboard'],
        summary: 'Lista os produtos mais vendidos',
        querystring: topProductsQuerySchema,
      },
    },
    dashboardController.topProducts.bind(dashboardController),
  );
}
