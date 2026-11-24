import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../shared/errors/AppError.js';
import { deleteKeysByPattern } from '../../shared/redis/redis.js';
import { decrementOrderStock } from '../payments/payments.inventory.js';
import type {
  CashMovementBody,
  CloseSessionBody,
  CreateSaleBody,
  OpenSessionBody,
} from './pos.schemas.js';
import {
  calculateExpectedBalance,
  calculateSaleTotals,
  centsToDecimalString,
  toMoneyCents,
  validateAndTotalPayments,
} from './pos.utils.js';

const sessionInclude = Prisma.validator<Prisma.CashSessionInclude>()({
  openedBy: { select: { id: true, name: true } },
  closedBy: { select: { id: true, name: true } },
  movements: { select: { type: true, amount: true } },
});

const saleInclude = Prisma.validator<Prisma.OrderInclude>()({
  items: {
    include: { product: { select: { name: true } }, kit: { select: { name: true } } },
  },
  posPayments: { orderBy: { createdAt: 'asc' } },
});

type SessionWithSummaryData = Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>;
type PosSale = Prisma.OrderGetPayload<{ include: typeof saleInclude }>;

export class PosService {
  async getCurrentSession() {
    const session = await prisma.cashSession.findFirst({
      where: { status: 'OPEN' },
      include: sessionInclude,
    });
    return session ? this.formatSession(session) : null;
  }

  async listSessions(page: number, limit: number) {
    const skip = (page - 1) * limit;
    const [total, sessions] = await Promise.all([
      prisma.cashSession.count(),
      prisma.cashSession.findMany({
        skip,
        take: limit,
        orderBy: { openedAt: 'desc' },
        include: sessionInclude,
      }),
    ]);
    return {
      data: sessions.map((session) => this.formatSession(session)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async openSession(input: OpenSessionBody, userId: string) {
    try {
      const session = await this.serializable(async (transaction) => {
        const open = await transaction.cashSession.findFirst({ where: { status: 'OPEN' } });
        if (open) throw new AppError('Já existe uma sessão de caixa aberta.', 409);
        return transaction.cashSession.create({
          data: {
            openingBalance: centsToDecimalString(toMoneyCents(input.openingBalance)),
            notes: input.notes ?? null,
            openedById: userId,
          },
          include: sessionInclude,
        });
      });
      return this.formatSession(session);
    } catch (error) {
      if (this.isUniqueError(error))
        throw new AppError('Já existe uma sessão de caixa aberta.', 409);
      throw error;
    }
  }

  async addSupply(sessionId: string, input: CashMovementBody, userId: string) {
    return this.addMovement(sessionId, input, userId, 'SUPPLY');
  }

  async addWithdrawal(sessionId: string, input: CashMovementBody, userId: string) {
    return this.addMovement(sessionId, input, userId, 'WITHDRAWAL');
  }

  async closeSession(sessionId: string, input: CloseSessionBody, userId: string) {
    const session = await this.serializable(async (transaction) => {
      const current = await transaction.cashSession.findUnique({
        where: { id: sessionId },
        include: sessionInclude,
      });
      if (!current) throw new AppError('Sessão de caixa não encontrada.', 404);
      if (current.status !== 'OPEN') throw new AppError('A sessão de caixa já está fechada.', 409);

      const expectedCents = this.expectedCents(current);
      const countedCents = toMoneyCents(input.countedBalance);
      const updated = await transaction.cashSession.updateMany({
        where: { id: sessionId, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          expectedBalance: centsToDecimalString(expectedCents),
          countedBalance: centsToDecimalString(countedCents),
          difference: centsToDecimalString(countedCents - expectedCents),
          closedAt: new Date(),
          closedById: userId,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        },
      });
      if (updated.count !== 1) throw new AppError('A sessão de caixa já foi fechada.', 409);
      return transaction.cashSession.findUniqueOrThrow({
        where: { id: sessionId },
        include: sessionInclude,
      });
    });
    return this.formatSession(session);
  }

  async createSale(input: CreateSaleBody, idempotencyKey: string, userId: string) {
    const key = idempotencyKey.trim();
    if (!key || key.length > 200) throw new AppError('Header Idempotency-Key inválido.', 400);

    const existing = await prisma.order.findUnique({
      where: { posIdempotencyKey: key },
      include: saleInclude,
    });
    if (existing) {
      this.assertSamePayload(existing, input);
      return this.saleResponse(existing);
    }

    let sale: PosSale;
    try {
      sale = await this.serializable(async (transaction) => {
        const repeated = await transaction.order.findUnique({
          where: { posIdempotencyKey: key },
          include: saleInclude,
        });
        if (repeated) {
          this.assertSamePayload(repeated, input);
          return repeated;
        }

        const session = await transaction.cashSession.findFirst({ where: { status: 'OPEN' } });
        if (!session)
          throw new AppError('Abra uma sessão de caixa antes de registrar a venda.', 409);

        const productIds = input.items
          .filter((item) => item.type === 'product')
          .map((item) => item.id);
        const kitIds = input.items.filter((item) => item.type === 'kit').map((item) => item.id);
        const [products, kits] = await Promise.all([
          transaction.product.findMany({
            where: { id: { in: productIds }, isActive: true, deletedAt: null },
            select: {
              id: true,
              name: true,
              price: true,
              sku: true,
              ncm: true,
              cest: true,
              cfop: true,
              origin: true,
              csosn: true,
              pisCst: true,
              cofinsCst: true,
              taxableUnit: true,
              fiscalStatus: true,
              fiscalProfile: true,
              barcodes: {
                where: { isPrimary: true },
                select: { code: true },
                take: 1,
              },
            },
          }),
          transaction.kit.findMany({
            where: { id: { in: kitIds }, isActive: true, deletedAt: null },
            select: {
              id: true,
              name: true,
              finalPrice: true,
              items: {
                select: {
                  product: { select: { name: true, isActive: true, deletedAt: true } },
                },
              },
            },
          }),
        ]);
        const productById = new Map(products.map((product) => [product.id, product]));
        const kitById = new Map(kits.map((kit) => [kit.id, kit]));

        const orderItems = input.items.map((item) => {
          if (item.type === 'product') {
            const product = productById.get(item.id);
            if (!product) throw new AppError('Produto indisponível.', 400);
            const unitPriceCents = toMoneyCents(product.price.toFixed(2));
            return {
              type: item.type,
              id: product.id,
              quantity: item.quantity,
              unitPriceCents,
              totalPriceCents: unitPriceCents * item.quantity,
              fiscalStatus: product.fiscalStatus,
              fiscalProfile: product.fiscalProfile,
              fiscalProductCode: product.sku ?? product.id,
              fiscalDescription: product.name,
              fiscalGtin: product.barcodes[0]?.code ?? null,
              fiscalNcm: product.ncm,
              fiscalCest: product.cest,
              fiscalCfop: product.cfop,
              fiscalOrigin: product.origin,
              fiscalCsosn: product.csosn,
              fiscalPisCst: product.pisCst,
              fiscalCofinsCst: product.cofinsCst,
              fiscalTaxableUnit: product.taxableUnit,
            };
          }
          const kit = kitById.get(item.id);
          if (!kit || kit.items.length === 0) throw new AppError('Kit indisponível.', 400);
          if (kit.items.some(({ product }) => !product.isActive || product.deletedAt !== null)) {
            throw new AppError(`O kit ${kit.name} possui item indisponível.`, 400);
          }
          const unitPriceCents = toMoneyCents(kit.finalPrice.toFixed(2));
          return {
            type: item.type,
            id: kit.id,
            quantity: item.quantity,
            unitPriceCents,
            totalPriceCents: unitPriceCents * item.quantity,
          };
        });
        const discountCents = toMoneyCents(input.discount ?? 0);
        const { subtotalCents, totalCents } = calculateSaleTotals(
          orderItems.map((item) => item.totalPriceCents),
          discountCents,
        );
        const payments = validateAndTotalPayments(input.payments, totalCents);

        const singleMethod = payments.length === 1 ? payments[0]!.method : null;
        const legacyPaymentMethod =
          singleMethod === 'CASH'
            ? ('CASH' as const)
            : singleMethod === 'PIX'
              ? ('PIX' as const)
              : singleMethod === 'DEBIT_CARD' || singleMethod === 'CREDIT_CARD'
                ? ('CREDIT_CARD' as const)
                : null;
        const created = await transaction.order.create({
          data: {
            code: this.createSaleCode(),
            status: 'CONFIRMED',
            channel: 'POS',
            deliveryMethod: 'PICKUP',
            paymentMethod: legacyPaymentMethod,
            customerName: input.customer?.name ?? 'Consumidor final',
            customerPhone: input.customer?.phone ?? '',
            customerCpf: input.customer?.cpf ?? null,
            subtotal: centsToDecimalString(subtotalCents),
            shippingCost: 0,
            discount: centsToDecimalString(discountCents),
            total: centsToDecimalString(totalCents),
            notes: input.notes ?? null,
            userId,
            cashSessionId: session.id,
            posIdempotencyKey: key,
            items: {
              create: orderItems.map((item) => ({
                quantity: item.quantity,
                unitPrice: centsToDecimalString(item.unitPriceCents),
                totalPrice: centsToDecimalString(item.totalPriceCents),
                productId: item.type === 'product' ? item.id : null,
                kitId: item.type === 'kit' ? item.id : null,
                ...(item.type === 'product' && {
                  fiscalStatus: item.fiscalStatus,
                  fiscalProfile: item.fiscalProfile,
                  fiscalProductCode: item.fiscalProductCode,
                  fiscalDescription: item.fiscalDescription,
                  fiscalGtin: item.fiscalGtin,
                  fiscalNcm: item.fiscalNcm,
                  fiscalCest: item.fiscalCest,
                  fiscalCfop: item.fiscalCfop,
                  fiscalOrigin: item.fiscalOrigin,
                  fiscalCsosn: item.fiscalCsosn,
                  fiscalPisCst: item.fiscalPisCst,
                  fiscalCofinsCst: item.fiscalCofinsCst,
                  fiscalTaxableUnit: item.fiscalTaxableUnit,
                }),
              })),
            },
            posPayments: {
              create: payments.map((payment) => ({
                method: payment.method,
                amount: centsToDecimalString(payment.amountCents),
                amountTendered:
                  payment.tenderedCents === null
                    ? null
                    : centsToDecimalString(payment.tenderedCents),
                changeAmount: centsToDecimalString(payment.changeCents),
                installments: payment.installments,
                authorizationCode: payment.authorizationCode ?? null,
              })),
            },
            statusHistory: {
              create: { status: 'CONFIRMED', note: 'Venda confirmada no PDV.' },
            },
          },
          include: saleInclude,
        });

        await decrementOrderStock(transaction, created.id, { userId });
        const cashPayment = payments.find((payment) => payment.method === 'CASH');
        if (cashPayment) {
          await transaction.cashMovement.create({
            data: {
              sessionId: session.id,
              type: 'CASH_SALE',
              amount: centsToDecimalString(cashPayment.amountCents),
              amountTendered: centsToDecimalString(cashPayment.tenderedCents!),
              changeAmount: centsToDecimalString(cashPayment.changeCents),
              description: `Venda ${created.code}`,
              orderId: created.id,
              userId,
            },
          });
        }
        return created;
      });
    } catch (error) {
      if (!this.isUniqueError(error)) throw error;
      const repeated = await prisma.order.findUnique({
        where: { posIdempotencyKey: key },
        include: saleInclude,
      });
      if (!repeated) throw new AppError('Conflito ao registrar a venda. Tente novamente.', 409);
      this.assertSamePayload(repeated, input);
      sale = repeated;
    }

    await this.clearCatalogCache();
    return this.saleResponse(sale);
  }

  private async addMovement(
    sessionId: string,
    input: CashMovementBody,
    userId: string,
    type: 'SUPPLY' | 'WITHDRAWAL',
  ) {
    const amountCents = toMoneyCents(input.amount);
    const session = await this.serializable(async (transaction) => {
      const current = await transaction.cashSession.findUnique({
        where: { id: sessionId },
        include: sessionInclude,
      });
      if (!current) throw new AppError('Sessão de caixa não encontrada.', 404);
      if (current.status !== 'OPEN') throw new AppError('A sessão de caixa está fechada.', 409);
      if (type === 'WITHDRAWAL' && amountCents > this.expectedCents(current)) {
        throw new AppError('A retirada não pode ser maior que o saldo esperado do caixa.', 409);
      }
      await transaction.cashMovement.create({
        data: {
          sessionId,
          type,
          amount: centsToDecimalString(amountCents),
          description: input.description,
          userId,
        },
      });
      return transaction.cashSession.findUniqueOrThrow({
        where: { id: sessionId },
        include: sessionInclude,
      });
    });
    return this.formatSession(session);
  }

  private expectedCents(session: SessionWithSummaryData) {
    return calculateExpectedBalance(
      toMoneyCents(session.openingBalance.toFixed(2)),
      session.movements.map((movement) => ({
        type: movement.type,
        amountCents: toMoneyCents(movement.amount.toFixed(2)),
      })),
    );
  }

  private formatSession(session: SessionWithSummaryData) {
    const totals = { supplies: 0, withdrawals: 0, cashSales: 0, refunds: 0, adjustments: 0 };
    for (const movement of session.movements) {
      const amount = toMoneyCents(movement.amount.toFixed(2));
      if (movement.type === 'SUPPLY') totals.supplies += amount;
      else if (movement.type === 'WITHDRAWAL') totals.withdrawals += amount;
      else if (movement.type === 'CASH_SALE') totals.cashSales += amount;
      else if (movement.type === 'REFUND') totals.refunds += amount;
      else totals.adjustments += amount;
    }
    return {
      id: session.id,
      status: session.status,
      openingBalance: Number(session.openingBalance),
      expectedBalance:
        session.expectedBalance === null
          ? this.expectedCents(session) / 100
          : Number(session.expectedBalance),
      countedBalance: session.countedBalance === null ? null : Number(session.countedBalance),
      difference: session.difference === null ? null : Number(session.difference),
      openedAt: session.openedAt,
      closedAt: session.closedAt,
      notes: session.notes,
      openedBy: session.openedBy,
      closedBy: session.closedBy,
      summary: {
        supplies: totals.supplies / 100,
        withdrawals: totals.withdrawals / 100,
        cashSales: totals.cashSales / 100,
        refunds: totals.refunds / 100,
        adjustments: totals.adjustments / 100,
      },
    };
  }

  private async saleResponse(sale: PosSale) {
    const session = sale.cashSessionId
      ? await prisma.cashSession.findUnique({
          where: { id: sale.cashSessionId },
          include: sessionInclude,
        })
      : null;
    return {
      order: {
        ...sale,
        subtotal: Number(sale.subtotal),
        shippingCost: Number(sale.shippingCost),
        discount: Number(sale.discount),
        total: Number(sale.total),
        items: sale.items.map((item) => ({
          ...item,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
          name: item.product?.name ?? item.kit?.name ?? 'Item',
        })),
        posPayments: sale.posPayments.map((payment) => ({
          ...payment,
          amount: Number(payment.amount),
          amountTendered: payment.amountTendered === null ? null : Number(payment.amountTendered),
          changeAmount: Number(payment.changeAmount),
        })),
      },
      session: session ? this.formatSession(session) : null,
    };
  }

  private assertSamePayload(sale: PosSale, input: CreateSaleBody) {
    const requested = {
      customerName: input.customer?.name ?? 'Consumidor final',
      customerPhone: input.customer?.phone ?? '',
      customerCpf: input.customer?.cpf ?? null,
      notes: input.notes ?? null,
      discount: toMoneyCents(input.discount ?? 0),
      items: input.items.map((item) => `${item.type}:${item.id}:${item.quantity}`).sort(),
      payments: input.payments
        .map((payment) =>
          [
            payment.method,
            toMoneyCents(payment.amount),
            payment.amountTendered === undefined ? null : toMoneyCents(payment.amountTendered),
            payment.installments ?? 1,
            payment.authorizationCode ?? null,
          ].join(':'),
        )
        .sort(),
    };
    const stored = {
      customerName: sale.customerName,
      customerPhone: sale.customerPhone,
      customerCpf: sale.customerCpf,
      notes: sale.notes,
      discount: toMoneyCents(sale.discount.toFixed(2)),
      items: sale.items
        .map(
          (item) =>
            `${item.productId ? 'product' : 'kit'}:${item.productId ?? item.kitId}:${item.quantity}`,
        )
        .sort(),
      payments: sale.posPayments
        .map((payment) =>
          [
            payment.method,
            toMoneyCents(payment.amount.toFixed(2)),
            payment.amountTendered === null
              ? null
              : toMoneyCents(payment.amountTendered.toFixed(2)),
            payment.installments,
            payment.authorizationCode,
          ].join(':'),
        )
        .sort(),
    };
    if (JSON.stringify(requested) !== JSON.stringify(stored)) {
      throw new AppError('A chave de idempotência já foi usada com outra venda.', 409);
    }
  }

  private createSaleCode() {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
    return `HAV-PDV-${timestamp}-${random}`;
  }

  private async clearCatalogCache() {
    await Promise.all([
      deleteKeysByPattern('catalog:products:*').catch(() => undefined),
      deleteKeysByPattern('catalog:kits:*').catch(() => undefined),
    ]);
  }

  private isUniqueError(error: unknown) {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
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
