import { Prisma } from '@prisma/client';
import { AppError } from '../../shared/errors/AppError.js';

type StockOrderItem = {
  quantity: number;
  product: { id: string; name: string } | null;
  kit: {
    items: Array<{
      quantity: number;
      product: { id: string; name: string };
    }>;
  } | null;
};

export function orderStockRequirements(items: StockOrderItem[]) {
  const required = new Map<string, { productId: string; name: string; quantity: number }>();

  const add = (productId: string, name: string, quantity: number) => {
    const current = required.get(productId);
    required.set(productId, {
      productId,
      name,
      quantity: (current?.quantity ?? 0) + quantity,
    });
  };

  for (const item of items) {
    if (item.product) add(item.product.id, item.product.name, item.quantity);
    for (const component of item.kit?.items ?? []) {
      add(component.product.id, component.product.name, component.quantity * item.quantity);
    }
  }

  return [...required.values()];
}

export async function decrementOrderStock(
  transaction: Prisma.TransactionClient,
  orderId: string,
  options: { allowNegative?: boolean; userId?: string } = {},
) {
  const items = await transaction.orderItem.findMany({
    where: { orderId },
    select: {
      quantity: true,
      product: { select: { id: true, name: true } },
      kit: {
        select: {
          items: {
            select: {
              quantity: true,
              product: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });

  for (const requirement of orderStockRequirements(items)) {
    const product = await transaction.product.findFirst({
      where: { id: requirement.productId, deletedAt: null },
      select: { id: true, stock: true, controlsBatch: true },
    });
    if (!product) {
      throw new AppError(`Produto ${requirement.name} não encontrado.`, 404);
    }

    if (!options.allowNegative && product.stock < requirement.quantity) {
      throw new AppError(`Estoque insuficiente para ${requirement.name}.`, 409);
    }

    const newStock = product.stock - requirement.quantity;
    const updated = await transaction.product.updateMany({
      where: { id: product.id, stock: product.stock },
      data: { stock: newStock },
    });
    if (updated.count !== 1) {
      throw new AppError(`O estoque de ${requirement.name} foi alterado. Tente novamente.`, 409);
    }

    if (!product.controlsBatch) {
      await transaction.stockMovement.create({
        data: {
          productId: product.id,
          type: 'OUT',
          quantity: requirement.quantity,
          previousStock: product.stock,
          newStock,
          reason: `Venda do pedido ${orderId}`,
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
        },
      });
      continue;
    }

    const now = new Date();
    const batches = await transaction.stockBatch.findMany({
      where: {
        productId: product.id,
        currentQuantity: { gt: 0 },
        expirationDate: { gt: now },
      },
      orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }],
    });
    const available = batches.reduce((total, batch) => total + batch.currentQuantity, 0);
    if (!options.allowNegative && available < requirement.quantity) {
      throw new AppError(`Estoque válido insuficiente para ${requirement.name}.`, 409);
    }

    let remaining = requirement.quantity;
    let runningStock = product.stock;
    for (const batch of batches) {
      if (remaining === 0) break;
      const quantity = Math.min(remaining, batch.currentQuantity);
      const consumed = await transaction.stockBatch.updateMany({
        where: { id: batch.id, currentQuantity: { gte: quantity } },
        data: { currentQuantity: { decrement: quantity } },
      });
      if (consumed.count !== 1) {
        throw new AppError(`O lote de ${requirement.name} foi alterado. Tente novamente.`, 409);
      }
      const previousStock = runningStock;
      runningStock -= quantity;
      await transaction.stockMovement.create({
        data: {
          productId: product.id,
          batchId: batch.id,
          type: 'OUT',
          quantity,
          previousStock,
          newStock: runningStock,
          reason: `Venda do pedido ${orderId}`,
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
        },
      });
      remaining -= quantity;
    }

    // Pagamentos já aprovados não podem ser descartados. Uma eventual falta física fica
    // explícita no ledger, sem atribuir a saída a um lote inexistente.
    if (remaining > 0) {
      const previousStock = runningStock;
      runningStock -= remaining;
      await transaction.stockMovement.create({
        data: {
          productId: product.id,
          type: 'OUT',
          quantity: remaining,
          previousStock,
          newStock: runningStock,
          reason: `Venda do pedido ${orderId} - saldo sem lote disponível`,
          ...(options.userId !== undefined ? { userId: options.userId } : {}),
        },
      });
    }
  }
}

export async function applyPaidPaymentStock(
  transaction: Prisma.TransactionClient,
  paymentId: string,
  orderId: string,
  paymentUpdate: Prisma.PaymentUpdateManyMutationInput,
) {
  const claimed = await transaction.payment.updateMany({
    where: { id: paymentId, status: { not: 'PAID' } },
    data: paymentUpdate,
  });
  if (claimed.count !== 1) return false;

  await decrementOrderStock(transaction, orderId, { allowNegative: true });
  return true;
}
