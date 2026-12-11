import { FastifyReply, FastifyRequest } from 'fastify';
import type {
  CashMovementBody,
  CloseSessionBody,
  CreateSaleBody,
  OpenSessionBody,
  PrintSessionBody,
} from './pos.schemas.js';
import { PosService } from './pos.service.js';
import { AppError } from '../../shared/errors/AppError.js';

export class PosController {
  private readonly service = new PosService();

  async current(request: FastifyRequest, reply: FastifyReply) {
    return reply.send(await this.service.getCurrentSession(request.user.role));
  }

  async shippingRules(_request: FastifyRequest, reply: FastifyReply) {
    return reply.send(await this.service.listShippingRules());
  }

  async sessions(request: FastifyRequest, reply: FastifyReply) {
    const { page, limit } = request.query as { page: number; limit: number };
    return reply.send(await this.service.listSessions(page, limit));
  }

  async open(request: FastifyRequest, reply: FastifyReply) {
    const session = await this.service.openSession(
      request.body as OpenSessionBody,
      request.user.sub,
    );
    return reply.status(201).send(session);
  }

  async supply(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    return reply.send(
      await this.service.addSupply(id, request.body as CashMovementBody, request.user.sub),
    );
  }

  async withdrawal(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    return reply.send(
      await this.service.addWithdrawal(id, request.body as CashMovementBody, request.user.sub),
    );
  }

  async close(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    return reply.send(
      await this.service.closeSession(
        id,
        request.body as CloseSessionBody,
        request.user.sub,
        request.user.role,
      ),
    );
  }

  async printSession(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const { kind } = request.body as PrintSessionBody;
    return reply.send(await this.service.printSession(id, kind, request.user.role));
  }

  async sale(request: FastifyRequest, reply: FastifyReply) {
    const header = request.headers['idempotency-key'];
    if (!header) throw new AppError('O header Idempotency-Key é obrigatório.', 400);
    if (Array.isArray(header)) throw new AppError('Informe apenas um header Idempotency-Key.', 400);
    const result = await this.service.createSale(
      request.body as CreateSaleBody,
      header,
      request.user.sub,
    );
    return reply.status(201).send(result);
  }
}
