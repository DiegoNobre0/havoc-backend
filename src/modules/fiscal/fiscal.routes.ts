import type { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import { FiscalController } from './fiscal.controller.js';
import { fiscalCancellationSchema } from './fiscal.post-issuance.js';
import { fiscalDocumentsQuerySchema, fiscalSummaryQuerySchema } from './fiscal.schemas.js';

const orderParams = z.object({ orderId: z.string().uuid() });

export async function fiscalRoutes(app: FastifyInstance) {
  const controller = new FiscalController();
  const routes = app.withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', verifyJwt);

  routes.get(
    '/settings',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: { tags: ['Fiscal'], security: [{ bearerAuth: [] }] },
    },
    controller.settings.bind(controller),
  );
  routes.put(
    '/settings',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: { tags: ['Fiscal'], security: [{ bearerAuth: [] }] },
    },
    controller.updateSettings.bind(controller),
  );

  const operationalQueryRoute = {
    preHandler: authorizeRoles(['ADMIN']),
    schema: { tags: ['Fiscal'], security: [{ bearerAuth: [] }] },
  };
  routes.get(
    '/documents',
    {
      ...operationalQueryRoute,
      schema: { ...operationalQueryRoute.schema, querystring: fiscalDocumentsQuerySchema },
    },
    controller.documents.bind(controller),
  );
  routes.get(
    '/summary',
    {
      ...operationalQueryRoute,
      schema: { ...operationalQueryRoute.schema, querystring: fiscalSummaryQuerySchema },
    },
    controller.summary.bind(controller),
  );

  const documentRoute = {
    preHandler: authorizeRoles(['ADMIN', 'OPERADOR']),
    schema: { tags: ['Fiscal'], security: [{ bearerAuth: [] }], params: orderParams },
  };
  routes.get('/orders/:orderId/document', documentRoute, controller.document.bind(controller));
  routes.get('/orders/:orderId/attempts', documentRoute, controller.attempts.bind(controller));
  routes.get('/orders/:orderId/document/xml', documentRoute, controller.xml.bind(controller));
  routes.get('/orders/:orderId/document/pdf', documentRoute, controller.pdf.bind(controller));
  routes.get(
    '/orders/:orderId/document/cancellation/xml',
    documentRoute,
    controller.cancellationXml.bind(controller),
  );
  routes.get(
    '/orders/:orderId/document/cancellation/pdf',
    documentRoute,
    controller.cancellationPdf.bind(controller),
  );
  routes.post('/orders/:orderId/issue', documentRoute, controller.issue.bind(controller));
  routes.post('/orders/:orderId/retry', documentRoute, controller.retry.bind(controller));
  routes.post('/orders/:orderId/reconcile', documentRoute, controller.reconcile.bind(controller));
  routes.post('/orders/:orderId/print', documentRoute, controller.print.bind(controller));
  routes.post(
    '/orders/:orderId/cancel',
    {
      preHandler: authorizeRoles(['ADMIN']),
      schema: {
        tags: ['Fiscal'],
        security: [{ bearerAuth: [] }],
        params: orderParams,
        body: fiscalCancellationSchema,
      },
    },
    controller.cancel.bind(controller),
  );
}
