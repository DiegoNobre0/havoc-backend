import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';
import { PaymentFeesController } from './payment-fees.controller.js';
import {
  bulkUpsertPaymentFeesSchema,
  listPaymentFeesQuerySchema,
  paymentFeeIdParamSchema,
} from './payment-fees.schemas.js';

export async function paymentFeesRoutes(app: FastifyInstance) {
  const controller = new PaymentFeesController();
  const routes = app.withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', verifyJwt);

  routes.get(
    '/',
    {
      preHandler: authorizeRoles(['ADMIN', 'OPERADOR']),
      schema: {
        tags: ['Taxas de Pagamento'],
        security: [{ bearerAuth: [] }],
        querystring: listPaymentFeesQuerySchema,
      },
    },
    controller.list.bind(controller),
  );

  routes.put(
    '/bulk',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: {
        tags: ['Taxas de Pagamento'],
        security: [{ bearerAuth: [] }],
        body: bulkUpsertPaymentFeesSchema,
      },
    },
    controller.upsertBulk.bind(controller),
  );

  routes.delete(
    '/:id',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: {
        tags: ['Taxas de Pagamento'],
        security: [{ bearerAuth: [] }],
        params: paymentFeeIdParamSchema,
      },
    },
    controller.delete.bind(controller),
  );
}
