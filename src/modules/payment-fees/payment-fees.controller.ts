import type { FastifyReply, FastifyRequest } from 'fastify';
import type { BulkUpsertPaymentFeesBody, ListPaymentFeesQuery } from './payment-fees.schemas.js';
import { PaymentFeesService } from './payment-fees.service.js';

export class PaymentFeesController {
  private readonly service = new PaymentFeesService();

  async list(request: FastifyRequest, reply: FastifyReply) {
    const { channel } = request.query as ListPaymentFeesQuery;
    return reply.send(await this.service.list(channel));
  }

  async upsertBulk(request: FastifyRequest, reply: FastifyReply) {
    const { rules } = request.body as BulkUpsertPaymentFeesBody;
    return reply.send(await this.service.upsertBulk(rules));
  }

  async delete(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    return reply.send(await this.service.delete(id));
  }
}
