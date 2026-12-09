import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../shared/errors/AppError.js';
import { parseFiscalSettingsMultipart } from './fiscal.multipart.js';
import { FiscalService } from './fiscal.service.js';
import type { FiscalCancellationInput } from './fiscal.post-issuance.js';
import type { FiscalDocumentsQuery, FiscalSummaryQuery } from './fiscal.schemas.js';

export class FiscalController {
  private readonly service = new FiscalService();

  async settings(_request: FastifyRequest, reply: FastifyReply) {
    return reply.send(await this.service.getSettings());
  }

  async updateSettings(request: FastifyRequest, reply: FastifyReply) {
    return reply.send(
      await this.service.updateSettings(await parseFiscalSettingsMultipart(request)),
    );
  }

  async documents(request: FastifyRequest, reply: FastifyReply) {
    return reply.send(await this.service.listDocuments(request.query as FiscalDocumentsQuery));
  }

  async summary(request: FastifyRequest, reply: FastifyReply) {
    return reply.send(await this.service.getSummary(request.query as FiscalSummaryQuery));
  }

  async document(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    return reply.send(await this.service.getDocument(orderId));
  }

  async attempts(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    return reply.send(await this.service.getAttempts(orderId));
  }

  async issue(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    const header = request.headers['idempotency-key'];
    if (Array.isArray(header)) throw new AppError('Informe apenas um header Idempotency-Key.', 400);
    return reply.send(await this.service.issue(orderId, request.user.sub, header));
  }

  async retry(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    const header = request.headers['idempotency-key'];
    if (Array.isArray(header)) throw new AppError('Informe apenas um header Idempotency-Key.', 400);
    return reply.send(await this.service.retry(orderId, request.user.sub, header));
  }

  async reconcile(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    return reply.send(await this.service.reconcile(orderId, request.user.sub));
  }

  async cancel(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    const header = request.headers['idempotency-key'];
    if (Array.isArray(header)) throw new AppError('Informe apenas um header Idempotency-Key.', 400);
    return reply.send(
      await this.service.cancel(
        orderId,
        (request.body as FiscalCancellationInput).justification,
        request.user.sub,
        header,
      ),
    );
  }

  async xml(request: FastifyRequest, reply: FastifyReply) {
    return this.file(request, reply, 'xml');
  }

  async pdf(request: FastifyRequest, reply: FastifyReply) {
    return this.file(request, reply, 'pdf');
  }

  async cancellationXml(request: FastifyRequest, reply: FastifyReply) {
    return this.cancellationFile(request, reply, 'xml');
  }

  async cancellationPdf(request: FastifyRequest, reply: FastifyReply) {
    return this.cancellationFile(request, reply, 'pdf');
  }

  async print(request: FastifyRequest, reply: FastifyReply) {
    const { orderId } = request.params as { orderId: string };
    return reply.send(await this.service.reprintOrderNfce(orderId));
  }

  private async file(request: FastifyRequest, reply: FastifyReply, type: 'xml' | 'pdf') {
    const { orderId } = request.params as { orderId: string };
    const file = await this.service.getDocumentFile(orderId, type);
    reply.header(
      'Content-Type',
      type === 'xml' ? 'application/xml; charset=utf-8' : 'application/pdf',
    );
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `inline; filename="${file.filename}"`);
    return reply.send(file.buffer);
  }

  private async cancellationFile(
    request: FastifyRequest,
    reply: FastifyReply,
    type: 'xml' | 'pdf',
  ) {
    const { orderId } = request.params as { orderId: string };
    const file = await this.service.getCancellationFile(orderId, type);
    reply.header(
      'Content-Type',
      type === 'xml' ? 'application/xml; charset=utf-8' : 'application/pdf',
    );
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `inline; filename="${file.filename}"`);
    return reply.send(file.buffer);
  }
}
