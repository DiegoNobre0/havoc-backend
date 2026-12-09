import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../shared/errors/AppError.js';
import { deleteKeysByPattern } from '../../shared/redis/redis.js';
import { centsToDecimalString, toMoneyCents } from '../pos/pos.utils.js';
import { CustomersService } from '../customers/customers.service.js';
import type { CreateExchangeBody } from './exchanges.schemas.js';
import { calculateExchangeSettlement } from './exchanges.utils.js';

const exchangeInclude = Prisma.validator<Prisma.ProductExchangeInclude>()({
  order: {
    select: { id: true, code: true, channel: true, customerName: true, customerPhone: true },
  },
  customer: { select: { id: true, name: true, phone: true, cpf: true, storeCredit: true } },
  user: { select: { id: true, name: true } },
  returnedItems: {
    include: { product: { select: { id: true, name: true, sku: true } } },
  },
  replacementItems: {
    include: { product: { select: { id: true, name: true, sku: true } } },
  },
});

export class ExchangesService {
  private readonly customersService = new CustomersService();

  async lookupOrder(q: string) {
    const query = q.trim();
    const digits = query.replace(/\D/g, '');
    const orders = await prisma.order.findMany({
      where: {
        deletedAt: null,
        status: { in: ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'] },
        OR: [
          { code: { contains: query, mode: 'insensitive' } },
          ...(digits.length >= 4
            ? [{ customerPhone: { contains: digits } }, { customerCpf: { contains: digits } }]
            : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        customer: { select: { id: true, name: true, phone: true, cpf: true, storeCredit: true } },
        items: {
          where: { productId: { not: null } },
          include: {
            product: { select: { id: true, name: true, sku: true, imageUrl: true } },
            exchangeReturnedItems: { select: { quantity: true } },
          },
        },
      },
    });

    return orders.map((order) => ({
      id: order.id,
      code: order.code,
      channel: order.channel,
      status: order.status,
      customerId: order.customerId,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerCpf: order.customerCpf,
      total: Number(order.total),
      createdAt: order.createdAt,
      customer: order.customer
        ? { ...order.customer, storeCredit: Number(order.customer.storeCredit) }
        : null,
      items: order.items.map((item) => {
        const alreadyReturnedQty = item.exchangeReturnedItems.reduce((s, r) => s + r.quantity, 0);
        const availableToReturnQty = Math.max(0, item.quantity - alreadyReturnedQty);
        return {
          orderItemId: item.id,
          productId: item.productId!,
          name: item.product?.name ?? item.fiscalDescription ?? 'Produto',
          sku: item.product?.sku ?? null,
          imageUrl: item.product?.imageUrl ?? null,
          quantity: item.quantity,
          alreadyReturnedQty,
          availableToReturnQty,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
        };
      }),
    }));
  }

  async list(page: number, limit: number, search?: string) {
    const skip = (page - 1) * limit;
    const where: Prisma.ProductExchangeWhereInput = search
      ? {
          OR: [
            { code: { contains: search, mode: 'insensitive' } },
            { reason: { contains: search, mode: 'insensitive' } },
            { order: { code: { contains: search, mode: 'insensitive' } } },
            { order: { customerName: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {};

    const [total, rows] = await Promise.all([
      prisma.productExchange.count({ where }),
      prisma.productExchange.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: exchangeInclude,
      }),
    ]);

    return {
      data: rows.map((row) => this.formatExchange(row)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async create(input: CreateExchangeBody, userId: string) {
    const exchange = await prisma.$transaction(
      async (tx) => {
        const order = await tx.order.findUnique({
          where: { id: input.orderId },
          include: {
            items: {
              include: { exchangeReturnedItems: { select: { quantity: true } } },
            },
          },
        });
        if (!order || order.deletedAt) throw new AppError('Pedido não encontrado.', 404);
        if (!['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'].includes(order.status)) {
          throw new AppError('Este pedido não está elegível para troca.', 422);
        }

        const returnedByOrderItem = new Map<string, number>();
        for (const reqItem of input.returnedItems) {
          returnedByOrderItem.set(
            reqItem.orderItemId,
            (returnedByOrderItem.get(reqItem.orderItemId) ?? 0) + reqItem.quantity,
          );
        }

        let returnedCents = 0;
        const returnedRecords: Array<{
          orderItemId: string;
          productId: string;
          quantity: number;
          unitPriceCents: number;
          totalPriceCents: number;
          condition: 'RESALE' | 'DAMAGED';
        }> = [];

        for (const reqItem of input.returnedItems) {
          const orderItem = order.items.find((i) => i.id === reqItem.orderItemId);
          if (!orderItem || !orderItem.productId) {
            throw new AppError('Item do pedido inválido para troca.', 400);
          }
          const alreadyReturned = orderItem.exchangeReturnedItems.reduce(
            (sum, r) => sum + r.quantity,
            0,
          );
          const requestedTotal = returnedByOrderItem.get(orderItem.id) ?? 0;
          if (alreadyReturned + requestedTotal > orderItem.quantity) {
            throw new AppError('Quantidade devolvida excede o disponível no pedido.', 422);
          }

          const unitPriceCents = toMoneyCents(orderItem.unitPrice.toFixed(2));
          const totalPriceCents = unitPriceCents * reqItem.quantity;
          returnedCents += totalPriceCents;
          returnedRecords.push({
            orderItemId: orderItem.id,
            productId: orderItem.productId,
            quantity: reqItem.quantity,
            unitPriceCents,
            totalPriceCents,
            condition: reqItem.condition,
          });
        }

        for (const item of returnedRecords) {
          if (item.condition === 'RESALE') {
            const product = await tx.product.findUniqueOrThrow({
              where: { id: item.productId },
              select: { stock: true },
            });
            const updatedProduct = await tx.product.update({
              where: { id: item.productId },
              data: { stock: { increment: item.quantity }, isActive: true },
              select: { stock: true },
            });
            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: 'IN',
                quantity: item.quantity,
                previousStock: product.stock,
                newStock: updatedProduct.stock,
                reason: `Devolução por troca (${order.code})`,
                userId,
              },
            });
          }
        }

        let replacementCents = 0;
        const replacementRecords: Array<{
          productId: string;
          quantity: number;
          unitPriceCents: number;
          totalPriceCents: number;
        }> = [];

        if (input.replacementItems.length > 0) {
          const productIds = [...new Set(input.replacementItems.map((i) => i.productId))];
          const products = await tx.product.findMany({
            where: { id: { in: productIds }, isActive: true, deletedAt: null },
            select: { id: true, name: true, price: true, stock: true },
          });
          const productMap = new Map(products.map((p) => [p.id, p]));

          for (const reqRep of input.replacementItems) {
            const product = productMap.get(reqRep.productId);
            if (!product) throw new AppError('Produto de substituição não encontrado.', 404);
            const decremented = await tx.product.updateMany({
              where: {
                id: product.id,
                stock: { gte: reqRep.quantity },
                isActive: true,
                deletedAt: null,
              },
              data: { stock: { decrement: reqRep.quantity } },
            });
            if (decremented.count !== 1) {
              throw new AppError(`Estoque insuficiente para ${product.name}.`, 409);
            }
            const after = await tx.product.findUniqueOrThrow({
              where: { id: product.id },
              select: { stock: true },
            });
            await tx.stockMovement.create({
              data: {
                productId: product.id,
                type: 'OUT',
                quantity: reqRep.quantity,
                previousStock: after.stock + reqRep.quantity,
                newStock: after.stock,
                reason: `Saída por troca (${order.code})`,
                userId,
              },
            });

            const unitPriceCents = toMoneyCents(product.price.toFixed(2));
            const totalPriceCents = unitPriceCents * reqRep.quantity;
            replacementCents += totalPriceCents;
            replacementRecords.push({
              productId: product.id,
              quantity: reqRep.quantity,
              unitPriceCents,
              totalPriceCents,
            });
          }
        }

        const settlement = calculateExchangeSettlement(
          returnedCents,
          replacementCents,
          input.refundMode,
        );

        let cashSessionId: string | null = null;
        if (settlement.settlementType === 'CUSTOMER_PAYS') {
          if (!input.paymentMethod) {
            throw new AppError('Informe a forma de pagamento para a diferença.', 422);
          }
          if (input.paymentMethod === 'CASH') {
            const openSession = await tx.cashSession.findFirst({ where: { status: 'OPEN' } });
            if (!openSession) {
              throw new AppError('Abra o caixa para receber diferença em dinheiro.', 409);
            }
            cashSessionId = openSession.id;
            await tx.cashMovement.create({
              data: {
                sessionId: openSession.id,
                type: 'CASH_SALE',
                amount: centsToDecimalString(settlement.customerPaysCents),
                description: `Diferença de troca (${order.code})`,
                orderId: order.id,
                userId,
              },
            });
          }
        } else if (settlement.settlementType === 'CASH_REFUND') {
          const openSession = await tx.cashSession.findFirst({ where: { status: 'OPEN' } });
          if (!openSession) {
            throw new AppError('Abra o caixa para realizar estorno em dinheiro.', 409);
          }
          cashSessionId = openSession.id;
          await tx.cashMovement.create({
            data: {
              sessionId: openSession.id,
              type: 'REFUND',
              amount: centsToDecimalString(settlement.refundOrCreditCents),
              description: `Estorno de troca (${order.code})`,
              orderId: order.id,
              userId,
            },
          });
        }

        let customerId = order.customerId;
        if (settlement.settlementType === 'STORE_CREDIT') {
          if (!customerId) {
            customerId = await this.customersService.upsertCustomerFromOrder(tx, {
              name: order.customerName,
              phone: order.customerPhone,
              cpf: order.customerCpf,
            });
          }
          if (!customerId) {
            throw new AppError(
              'O pedido não possui cliente identificado com CPF/telefone para gerar crédito em loja.',
              422,
            );
          }
          await tx.customer.update({
            where: { id: customerId },
            data: {
              storeCredit: { increment: centsToDecimalString(settlement.refundOrCreditCents) },
            },
          });
          if (!order.customerId) {
            await tx.order.update({ where: { id: order.id }, data: { customerId } });
          }
        }

        const code = `TRC-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
        return tx.productExchange.create({
          data: {
            code,
            orderId: order.id,
            customerId,
            userId,
            cashSessionId,
            reason: input.reason,
            returnedTotal: centsToDecimalString(settlement.returnedCents),
            replacementTotal: centsToDecimalString(settlement.replacementCents),
            difference: centsToDecimalString(settlement.differenceCents),
            settlementType: settlement.settlementType,
            paymentMethod:
              settlement.settlementType === 'CUSTOMER_PAYS' ? (input.paymentMethod ?? null) : null,
            notes: input.notes ?? null,
            returnedItems: {
              create: returnedRecords.map((item) => ({
                orderItemId: item.orderItemId,
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: centsToDecimalString(item.unitPriceCents),
                totalPrice: centsToDecimalString(item.totalPriceCents),
                condition: item.condition,
              })),
            },
            ...(replacementRecords.length > 0 && {
              replacementItems: {
                create: replacementRecords.map((item) => ({
                  productId: item.productId,
                  quantity: item.quantity,
                  unitPrice: centsToDecimalString(item.unitPriceCents),
                  totalPrice: centsToDecimalString(item.totalPriceCents),
                })),
              },
            }),
          },
          include: exchangeInclude,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    await deleteKeysByPattern('catalog:products:*').catch(() => undefined);
    return this.formatExchange(exchange);
  }

  private formatExchange(
    row: Prisma.ProductExchangeGetPayload<{ include: typeof exchangeInclude }>,
  ) {
    return {
      ...row,
      returnedTotal: Number(row.returnedTotal),
      replacementTotal: Number(row.replacementTotal),
      difference: Number(row.difference),
      customer: row.customer
        ? { ...row.customer, storeCredit: Number(row.customer.storeCredit) }
        : null,
      returnedItems: row.returnedItems.map((item) => ({
        ...item,
        unitPrice: Number(item.unitPrice),
        totalPrice: Number(item.totalPrice),
      })),
      replacementItems: row.replacementItems.map((item) => ({
        ...item,
        unitPrice: Number(item.unitPrice),
        totalPrice: Number(item.totalPrice),
      })),
    };
  }
}
