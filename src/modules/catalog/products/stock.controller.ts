import { FastifyReply, FastifyRequest } from 'fastify';
import { StockMovementInput, StockService } from './stock.service.js';

export class StockController {
  private service = new StockService();

  async createMovement(
    request: FastifyRequest<{ Params: { id: string }; Body: StockMovementInput }>,
    reply: FastifyReply,
  ) {
    const result = await this.service.createMovement(
      request.params.id,
      request.body,
      request.user.sub,
    );
    return reply.status(201).send(result);
  }

  async listMovements(
    request: FastifyRequest<{
      Params: { id: string };
      Querystring: { page: number; limit: number };
    }>,
    reply: FastifyReply,
  ) {
    return reply.send(
      await this.service.listMovements(request.params.id, request.query.page, request.query.limit),
    );
  }

  async listBatches(
    request: FastifyRequest<{ Params: { id: string }; Querystring: { expiringDays?: number } }>,
    reply: FastifyReply,
  ) {
    return reply.send(
      await this.service.listBatches(request.params.id, request.query.expiringDays),
    );
  }

  async summary(
    request: FastifyRequest<{ Querystring: { expiringDays: number } }>,
    reply: FastifyReply,
  ) {
    return reply.send(await this.service.summary(request.query.expiringDays));
  }
}
