import { Prisma } from '@prisma/client';
import { prisma } from '../../../database/prisma.js';
import { AppError } from '../../../shared/errors/AppError.js';
import { deleteKeysByPattern } from '../../../shared/redis/redis.js';
import { isUsableExpirationDate } from './stock.utils.js';

export interface StockMovementInput {
  operation: 'IN' | 'OUT' | 'ADJUST';
  quantity: number;
  reason?: string;
  batchCode?: string;
  expirationDate?: Date;
  unitCost?: number;
}

export class StockService {
  async createMovement(productId: string, input: StockMovementInput, userId: string) {
    const result = await this.serializable(async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: productId, deletedAt: null },
      });
      if (!product) throw new AppError('Produto não encontrado.', 404);

      if (input.operation === 'ADJUST') {
        if (product.controlsBatch) {
          throw new AppError(
            'Produtos controlados por lote devem ser ajustados por entrada ou saída.',
            422,
          );
        }
        if (input.quantity === product.stock) {
          throw new AppError('O saldo informado já é o saldo atual do produto.', 422);
        }

        const movement = await tx.stockMovement.create({
          data: {
            productId,
            type: 'ADJUSTMENT',
            quantity: Math.abs(input.quantity - product.stock),
            previousStock: product.stock,
            newStock: input.quantity,
            ...(input.reason !== undefined && { reason: input.reason }),
            userId,
          },
        });
        await tx.product.update({ where: { id: productId }, data: { stock: input.quantity } });
        return {
          productId,
          previousStock: product.stock,
          newStock: input.quantity,
          movements: [movement],
        };
      }

      if (input.operation === 'IN') {
        let batchId: string | undefined;
        if (product.controlsBatch) {
          if (!input.batchCode || !input.expirationDate) {
            throw new AppError('Lote e validade são obrigatórios para esta entrada.', 422);
          }
          if (!isUsableExpirationDate(input.expirationDate)) {
            throw new AppError('Não é permitido receber lote vencido.', 422);
          }

          const existingBatch = await tx.stockBatch.findUnique({
            where: { productId_code: { productId, code: input.batchCode } },
          });
          if (existingBatch) {
            if (existingBatch.expirationDate.getTime() !== input.expirationDate.getTime()) {
              throw new AppError('O lote já existe com uma validade diferente.', 409);
            }
            if (!isUsableExpirationDate(existingBatch.expirationDate)) {
              throw new AppError('Não é permitido acumular estoque em lote vencido.', 422);
            }
            const batch = await tx.stockBatch.update({
              where: { id: existingBatch.id },
              data: {
                initialQuantity: { increment: input.quantity },
                currentQuantity: { increment: input.quantity },
                ...(input.unitCost !== undefined && { unitCost: input.unitCost }),
              },
            });
            batchId = batch.id;
          } else {
            const batch = await tx.stockBatch.create({
              data: {
                productId,
                code: input.batchCode,
                expirationDate: input.expirationDate,
                initialQuantity: input.quantity,
                currentQuantity: input.quantity,
                ...(input.unitCost !== undefined && { unitCost: input.unitCost }),
              },
            });
            batchId = batch.id;
          }
        }

        const newStock = product.stock + input.quantity;
        const movement = await tx.stockMovement.create({
          data: {
            productId,
            ...(batchId !== undefined && { batchId }),
            type: 'IN',
            quantity: input.quantity,
            previousStock: product.stock,
            newStock,
            ...(input.reason !== undefined && { reason: input.reason }),
            userId,
          },
        });
        await tx.product.update({ where: { id: productId }, data: { stock: newStock } });
        return { productId, previousStock: product.stock, newStock, movements: [movement] };
      }

      if (!product.controlsBatch) {
        if (input.quantity > product.stock) {
          throw new AppError('Estoque insuficiente para esta saída.', 422);
        }
        const newStock = product.stock - input.quantity;
        const movement = await tx.stockMovement.create({
          data: {
            productId,
            type: 'OUT',
            quantity: input.quantity,
            previousStock: product.stock,
            newStock,
            ...(input.reason !== undefined && { reason: input.reason }),
            userId,
          },
        });
        await tx.product.update({ where: { id: productId }, data: { stock: newStock } });
        return { productId, previousStock: product.stock, newStock, movements: [movement] };
      }

      const now = new Date();
      const batches = await tx.stockBatch.findMany({
        where: { productId, currentQuantity: { gt: 0 }, expirationDate: { gt: now } },
        orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }],
      });
      const available = batches.reduce((total, batch) => total + batch.currentQuantity, 0);
      if (input.quantity > available || input.quantity > product.stock) {
        throw new AppError('Estoque válido insuficiente para esta saída.', 422);
      }

      let remaining = input.quantity;
      let runningStock = product.stock;
      const movements = [];
      for (const batch of batches) {
        if (remaining === 0) break;
        const quantity = Math.min(remaining, batch.currentQuantity);
        await tx.stockBatch.update({
          where: { id: batch.id },
          data: { currentQuantity: { decrement: quantity } },
        });
        const previousStock = runningStock;
        runningStock -= quantity;
        movements.push(
          await tx.stockMovement.create({
            data: {
              productId,
              batchId: batch.id,
              type: 'OUT',
              quantity,
              previousStock,
              newStock: runningStock,
              ...(input.reason !== undefined && { reason: input.reason }),
              userId,
            },
          }),
        );
        remaining -= quantity;
      }
      await tx.product.update({ where: { id: productId }, data: { stock: runningStock } });
      return { productId, previousStock: product.stock, newStock: runningStock, movements };
    });
    await deleteKeysByPattern('catalog:products:*');
    return result;
  }

  async listMovements(productId: string, page: number, limit: number) {
    await this.requireProduct(productId);
    const where = { productId };
    const [total, data] = await Promise.all([
      prisma.stockMovement.count({ where }),
      prisma.stockMovement.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        include: {
          batch: { select: { id: true, code: true, expirationDate: true } },
          user: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async listBatches(productId: string, expiringDays?: number) {
    await this.requireProduct(productId);
    const now = new Date();
    const expirationDate =
      expiringDays === undefined
        ? undefined
        : { gt: now, lte: new Date(now.getTime() + expiringDays * 86_400_000) };
    return prisma.stockBatch.findMany({
      where: { productId, ...(expirationDate && { expirationDate }) },
      orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }],
    });
  }

  async summary(expiringDays: number) {
    const now = new Date();
    const expiringUntil = new Date(now.getTime() + expiringDays * 86_400_000);
    const activeProduct = { product: { deletedAt: null }, currentQuantity: { gt: 0 } };
    const [lowStockCount, expiredBatchCount, expiringBatchCount] = await Promise.all([
      prisma.product.count({
        where: { deletedAt: null, stock: { lte: prisma.product.fields.stock_min } },
      }),
      prisma.stockBatch.count({
        where: { ...activeProduct, expirationDate: { lte: now } },
      }),
      prisma.stockBatch.count({
        where: { ...activeProduct, expirationDate: { gt: now, lte: expiringUntil } },
      }),
    ]);
    return { lowStockCount, expiredBatchCount, expiringBatchCount, expiringDays };
  }

  private async requireProduct(productId: string) {
    const product = await prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new AppError('Produto não encontrado.', 404);
  }

  private async serializable<T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        const retryable =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
        if (!retryable) throw error;
        if (attempt === 2) {
          throw new AppError('A operação conflitou com outra alteração. Tente novamente.', 409);
        }
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
    throw new AppError('Não foi possível concluir a operação concorrente.', 409);
  }
}
