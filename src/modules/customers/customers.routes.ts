import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { verifyJwt } from '../../shared/middlewares/verify-jwt.js';
import { authorizeRoles } from '../../shared/middlewares/role.middleware.js';
import { CustomersController } from './customers.controller.js';
import {
  createCustomerSchema,
  customerIdParamsSchema,
  listCustomersQuerySchema,
  lookupCustomerQuerySchema,
  updateCustomerSchema,
} from './customers.schemas.js';

export async function customersRoutes(app: FastifyInstance) {
  const controller = new CustomersController();
  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.addHook('onRequest', verifyJwt);

  routes.get(
    '/',
    {
      preHandler: [authorizeRoles(['ADMIN'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Lista clientes com resumo de compras',
        security: [{ bearerAuth: [] }],
        querystring: listCustomersQuerySchema,
      },
    },
    controller.list.bind(controller),
  );

  routes.get(
    '/lookup',
    {
      preHandler: [authorizeRoles(['ADMIN', 'OPERADOR'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Busca rápida de cliente por CPF, telefone ou nome para o PDV',
        security: [{ bearerAuth: [] }],
        querystring: lookupCustomerQuerySchema,
      },
    },
    controller.lookup.bind(controller),
  );

  routes.get(
    '/:id',
    {
      preHandler: [authorizeRoles(['ADMIN'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Detalhes e histórico de compras do cliente',
        security: [{ bearerAuth: [] }],
        params: customerIdParamsSchema,
      },
    },
    controller.getById.bind(controller),
  );

  routes.post(
    '/',
    {
      preHandler: [authorizeRoles(['ADMIN', 'OPERADOR'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Cadastra um novo cliente',
        security: [{ bearerAuth: [] }],
        body: createCustomerSchema,
      },
    },
    controller.create.bind(controller),
  );

  routes.put(
    '/:id',
    {
      preHandler: [authorizeRoles(['ADMIN', 'OPERADOR'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Atualiza dados de um cliente',
        security: [{ bearerAuth: [] }],
        params: customerIdParamsSchema,
        body: updateCustomerSchema,
      },
    },
    controller.update.bind(controller),
  );

  routes.delete(
    '/:id',
    {
      preHandler: [authorizeRoles(['ADMIN'])],
      schema: {
        tags: ['Clientes'],
        summary: 'Remove um cliente',
        security: [{ bearerAuth: [] }],
        params: customerIdParamsSchema,
      },
    },
    controller.delete.bind(controller),
  );
}
