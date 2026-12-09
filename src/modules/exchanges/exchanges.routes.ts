import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';
import { ExchangesController } from './exchanges.controller.js';
import {
  createExchangeSchema,
  listExchangesQuerySchema,
  lookupOrderQuerySchema,
} from './exchanges.schemas.js';

export async function exchangesRoutes(app: FastifyInstance) {
  const controller = new ExchangesController();
  const routes = app.withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', verifyJwt);
  app.addHook('preHandler', authorizeRoles(['ADMIN', 'OPERADOR']));

  routes.get(
    '/lookup-order',
    {
      schema: {
        tags: ['Trocas'],
        security: [{ bearerAuth: [] }],
        querystring: lookupOrderQuerySchema,
      },
    },
    controller.lookupOrder.bind(controller),
  );

  routes.get(
    '/',
    {
      schema: {
        tags: ['Trocas'],
        security: [{ bearerAuth: [] }],
        querystring: listExchangesQuerySchema,
      },
    },
    controller.list.bind(controller),
  );

  routes.post(
    '/',
    {
      schema: {
        tags: ['Trocas'],
        security: [{ bearerAuth: [] }],
        body: createExchangeSchema,
      },
    },
    controller.create.bind(controller),
  );
}
