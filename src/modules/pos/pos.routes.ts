import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';
import { PosController } from './pos.controller.js';
import {
  cashMovementSchema,
  closeSessionSchema,
  createSaleSchema,
  openSessionSchema,
  printSessionSchema,
  sessionIdParamSchema,
  sessionsQuerySchema,
} from './pos.schemas.js';

export async function posRoutes(app: FastifyInstance) {
  const controller = new PosController();
  const routes = app.withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', verifyJwt);
  app.addHook('preHandler', authorizeRoles(['ADMIN', 'OPERADOR']));

  routes.get(
    '/session/current',
    {
      schema: { tags: ['PDV'], security: [{ bearerAuth: [] }] },
    },
    controller.current.bind(controller),
  );
  routes.get(
    '/shipping-rules',
    {
      schema: { tags: ['PDV'], security: [{ bearerAuth: [] }] },
    },
    controller.shippingRules.bind(controller),
  );
  routes.get(
    '/sessions',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: { tags: ['PDV'], security: [{ bearerAuth: [] }], querystring: sessionsQuerySchema },
    },
    controller.sessions.bind(controller),
  );
  routes.post(
    '/session/open',
    {
      schema: { tags: ['PDV'], security: [{ bearerAuth: [] }], body: openSessionSchema },
    },
    controller.open.bind(controller),
  );
  routes.post(
    '/session/:id/supply',
    {
      schema: {
        tags: ['PDV'],
        security: [{ bearerAuth: [] }],
        params: sessionIdParamSchema,
        body: cashMovementSchema,
      },
    },
    controller.supply.bind(controller),
  );
  routes.post(
    '/session/:id/withdrawal',
    {
      schema: {
        tags: ['PDV'],
        security: [{ bearerAuth: [] }],
        params: sessionIdParamSchema,
        body: cashMovementSchema,
      },
    },
    controller.withdrawal.bind(controller),
  );
  routes.post(
    '/session/:id/close',
    {
      schema: {
        tags: ['PDV'],
        security: [{ bearerAuth: [] }],
        params: sessionIdParamSchema,
        body: closeSessionSchema,
      },
    },
    controller.close.bind(controller),
  );
  routes.post(
    '/session/:id/print',
    {
      schema: {
        tags: ['PDV'],
        security: [{ bearerAuth: [] }],
        params: sessionIdParamSchema,
        body: printSessionSchema,
      },
    },
    controller.printSession.bind(controller),
  );
  routes.post(
    '/sales',
    {
      schema: { tags: ['PDV'], security: [{ bearerAuth: [] }], body: createSaleSchema },
    },
    controller.sale.bind(controller),
  );
}
