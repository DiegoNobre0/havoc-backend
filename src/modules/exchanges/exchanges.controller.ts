import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  CreateExchangeBody,
  ListExchangesQuery,
  LookupOrderQuery,
} from './exchanges.schemas.js';
import { ExchangesService } from './exchanges.service.js';

export class ExchangesController {
  private readonly service = new ExchangesService();

  async lookupOrder(request: FastifyRequest, reply: FastifyReply) {
    const { q } = request.query as LookupOrderQuery;
    return reply.send(await this.service.lookupOrder(q));
  }

  async list(request: FastifyRequest, reply: FastifyReply) {
    const { page, limit, search } = request.query as ListExchangesQuery;
    return reply.send(await this.service.list(page, limit, search));
  }

  async create(request: FastifyRequest, reply: FastifyReply) {
    const created = await this.service.create(request.body as CreateExchangeBody, request.user.sub);
    return reply.status(201).send(created);
  }
}
