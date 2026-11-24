import { FastifyError, FastifyReply, FastifyRequest } from 'fastify'; // Importamos o FastifyError
import { AppError } from '../errors/AppError.js';
import { Prisma } from '@prisma/client';

export function errorHandler(
  error: FastifyError | AppError | Error, // Tipamos explicitamente os tipos de erro possíveis
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send({
      status: 'error',
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const target = Array.isArray(error.meta?.target)
      ? error.meta.target.join(',')
      : String(error.meta?.target ?? '');
    const message = target.includes('sku')
      ? 'SKU já cadastrado.'
      : target.includes('code') && target.includes('productId')
        ? 'Lote já cadastrado para este produto.'
        : target.includes('code')
          ? 'Código de barras já cadastrado.'
          : 'Registro duplicado.';
    return reply.status(409).send({ status: 'error', message });
  }

  // Se o erro vier da própria validação do Zod (Fastify/Zod integration) ou outros plugins
  if ('statusCode' in error && typeof error.statusCode === 'number') {
    return reply.status(error.statusCode).send({
      status: 'error',
      message: error.message,
    });
  }

  console.error(error);

  return reply.status(500).send({
    status: 'error',
    message: 'Internal server error',
  });
}
