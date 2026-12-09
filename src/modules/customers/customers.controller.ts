import { FastifyReply, FastifyRequest } from 'fastify';
import { CustomersService } from './customers.service.js';
import type {
  CreateCustomerInput,
  CustomerIdParams,
  ListCustomersQuery,
  LookupCustomerQuery,
  UpdateCustomerInput,
} from './customers.schemas.js';

export class CustomersController {
  private readonly service = new CustomersService();

  async list(request: FastifyRequest<{ Querystring: ListCustomersQuery }>, reply: FastifyReply) {
    return reply.send(await this.service.list(request.query));
  }

  async lookup(request: FastifyRequest<{ Querystring: LookupCustomerQuery }>, reply: FastifyReply) {
    return reply.send(await this.service.lookupForPos(request.query));
  }

  async getById(request: FastifyRequest<{ Params: CustomerIdParams }>, reply: FastifyReply) {
    return reply.send(await this.service.getById(request.params.id));
  }

  async create(request: FastifyRequest<{ Body: CreateCustomerInput }>, reply: FastifyReply) {
    return reply.status(201).send(await this.service.create(request.body));
  }

  async update(
    request: FastifyRequest<{ Params: CustomerIdParams; Body: UpdateCustomerInput }>,
    reply: FastifyReply,
  ) {
    return reply.send(await this.service.update(request.params.id, request.body));
  }

  async delete(request: FastifyRequest<{ Params: CustomerIdParams }>, reply: FastifyReply) {
    return reply.send(await this.service.delete(request.params.id));
  }
}
