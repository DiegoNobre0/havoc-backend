import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../shared/errors/AppError.js';
import { orderPrintEvent } from '../../shared/order-events.js';
import { deleteKeysByPattern } from '../../shared/redis/redis.js';
import { io } from '../../shared/socket/socket.js';
import { decrementOrderStock } from '../payments/payments.inventory.js';
import type {
  CashMovementBody,
  CloseSessionBody,
  CreateSaleBody,
  OpenSessionBody,
} from './pos.schemas.js';
import {
  buildPaymentConference,
  calculateBreakdownTotalCents,
  calculateExpectedBalance,
  calculateSaleTotals,
  centsToDecimalString,
  toMoneyCents,
  validateAndTotalPayments,
  type PaymentConferenceSummary,
} from './pos.utils.js';
import {
  buildCashClosingPrintPayload,
  buildCashOpeningPrintPayload,
  summarizeCashSessionOrders,
  type CashPrintOrderSummary,
} from './cash-session-print.utils.js';
import { CustomersService } from '../customers/customers.service.js';
import { resolveRuleForPayment } from '../payment-fees/payment-fees.service.js';
import { calculatePaymentFee } from '../payment-fees/payment-fees.utils.js';

const sessionInclude = Prisma.validator<Prisma.CashSessionInclude>()({
  openedBy: { select: { id: true, name: true } },
  closedBy: { select: { id: true, name: true } },
  movements: { select: { type: true, amount: true, changeAmount: true, createdAt: true } },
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
  private readonly customersService = new CustomersService();
  async getCurrentSession(userRole?: string) {
    const session = await prisma.cashSession.findFirst({
      where: { status: 'OPEN' },
      include: sessionInclude,
    });
    return session
      ? this.formatSession(session, {
          hideExpected: userRole !== undefined && userRole !== 'ADMIN',
        })
      : null;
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
    const ordersBySession = await this.loadSessionOrdersMap(sessions.map((s) => s.id));
    return {
      data: sessions.map((session) =>
        this.formatSession(session, { orders: ordersBySession.get(session.id) ?? [] }),
      ),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async listShippingRules() {
    const rules = await prisma.shippingRule.findMany({
      where: { isActive: true },
      orderBy: [{ price: 'asc' }, { name: 'asc' }],
    });
    return rules.map((rule) => ({
      ...rule,
      price: Number(rule.price),
    }));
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
      const formatted = this.formatSession(session);
      if (io) {
        io.to('loja_fisica').emit(
          'imprimir_caixa',
          buildCashOpeningPrintPayload({
            id: session.id,
            openedAt: session.openedAt,
            openingBalance: Number(session.openingBalance),
            notes: session.notes,
            openedBy: session.openedBy,
          }),
        );
      }
      return formatted;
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

  async closeSession(
    sessionId: string,
    input: CloseSessionBody,
    userId: string,
    userRole?: string,
  ) {
    const session = await this.serializable(async (transaction) => {
      const current = await transaction.cashSession.findUnique({
        where: { id: sessionId },
        include: sessionInclude,
      });
      if (!current) throw new AppError('Sessão de caixa não encontrada.', 404);
      if (current.status !== 'OPEN') throw new AppError('A sessão de caixa já está fechada.', 409);

      const expectedCents = this.expectedCents(current);
      const breakdownCents =
        input.countedBreakdown && Object.keys(input.countedBreakdown).length > 0
          ? calculateBreakdownTotalCents(input.countedBreakdown)
          : null;
      const countedCents = breakdownCents ?? toMoneyCents(input.countedBalance);

      const sessionPayments = await transaction.posPayment.findMany({
        where: { order: { cashSessionId: sessionId, status: { not: 'CANCELLED' } } },
        select: { method: true, amount: true },
      });
      let expectedPixCents = 0;
      let expectedDebitCents = 0;
      let expectedCreditCents = 0;
      for (const payment of sessionPayments) {
        const cents = toMoneyCents(payment.amount.toFixed(2));
        if (payment.method === 'PIX') expectedPixCents += cents;
        else if (payment.method === 'DEBIT_CARD') expectedDebitCents += cents;
        else if (payment.method === 'CREDIT_CARD') expectedCreditCents += cents;
      }

      const countedPixCents =
        input.countedPix !== undefined ? toMoneyCents(input.countedPix) : expectedPixCents;
      const countedDebitCents =
        input.countedDebit !== undefined ? toMoneyCents(input.countedDebit) : expectedDebitCents;
      const countedCreditCents =
        input.countedCredit !== undefined ? toMoneyCents(input.countedCredit) : expectedCreditCents;

      const blindClose = userRole !== undefined && userRole !== 'ADMIN';
      const paymentConference = buildPaymentConference({
        expectedCashCents: expectedCents,
        countedCashCents: countedCents,
        expectedPixCents,
        countedPixCents,
        expectedDebitCents,
        countedDebitCents,
        expectedCreditCents,
        countedCreditCents,
        blindClose,
      });

      const updated = await transaction.cashSession.updateMany({
        where: { id: sessionId, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          expectedBalance: centsToDecimalString(expectedCents),
          countedBalance: centsToDecimalString(countedCents),
          difference: centsToDecimalString(countedCents - expectedCents),
          ...(input.countedBreakdown ? { countedBreakdown: input.countedBreakdown } : {}),
          paymentConference,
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
    const hideExpected = userRole !== undefined && userRole !== 'ADMIN';
    const ordersBySession = hideExpected
      ? new Map<string, CashPrintOrderSummary[]>()
      : await this.loadSessionOrdersMap([session.id]);
    const formatted = this.formatSession(session, {
      hideExpected,
      orders: ordersBySession.get(session.id) ?? [],
    });
    await this.emitCashClosingPrint(session.id, userRole).catch(() => undefined);
    return formatted;
  }

  async printSession(sessionId: string, kind: 'opening' | 'closing', userRole?: string) {
    const session = await prisma.cashSession.findUnique({
      where: { id: sessionId },
      include: sessionInclude,
    });
    if (!session) throw new AppError('Sessão de caixa não encontrada.', 404);

    if (kind === 'opening') {
      const payload = buildCashOpeningPrintPayload({
        id: session.id,
        openedAt: session.openedAt,
        openingBalance: Number(session.openingBalance),
        notes: session.notes,
        openedBy: session.openedBy,
      });
      if (io) io.to('loja_fisica').emit('imprimir_caixa', payload);
      return { printed: true, payload };
    }

    if (session.status !== 'CLOSED' || !session.closedAt) {
      throw new AppError('Feche o caixa antes de imprimir a nota de fechamento.', 409);
    }

    const payload = await this.emitCashClosingPrint(session.id, userRole);
    return { printed: true, payload };
  }

  private async emitCashClosingPrint(sessionId: string, userRole?: string) {
    const [session, orders, movements] = await Promise.all([
      prisma.cashSession.findUnique({ where: { id: sessionId }, include: sessionInclude }),
      prisma.order.findMany({
        where: { cashSessionId: sessionId },
        select: {
          status: true,
          subtotal: true,
          shippingCost: true,
          discount: true,
          total: true,
          paymentFeeTotal: true,
          netTotal: true,
          items: { select: { quantity: true } },
          posPayments: { select: { method: true, amount: true } },
        },
      }),
      prisma.cashMovement.findMany({
        where: { sessionId },
        orderBy: { createdAt: 'asc' },
        include: { user: { select: { name: true } } },
      }),
    ]);

    if (!session || !session.closedAt) return null;

    const payload = buildCashClosingPrintPayload({
      session: {
        id: session.id,
        openedAt: session.openedAt,
        closedAt: session.closedAt,
        openingBalance: Number(session.openingBalance),
        expectedBalance: session.expectedBalance === null ? null : Number(session.expectedBalance),
        countedBalance: Number(session.countedBalance ?? 0),
        difference: session.difference === null ? null : Number(session.difference),
        countedBreakdown: (session.countedBreakdown as Record<string, number> | null) ?? null,
        paymentConference: (session.paymentConference as PaymentConferenceSummary | null) ?? null,
        notes: session.notes,
        openedBy: session.openedBy,
        closedBy: session.closedBy,
      },
      orders: orders.map((order) => ({
        status: order.status,
        subtotal: Number(order.subtotal),
        shippingCost: Number(order.shippingCost),
        discount: Number(order.discount),
        total: Number(order.total),
        paymentFeeTotal: Number(order.paymentFeeTotal),
        netTotal: Number(order.netTotal),
        itemsCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
        posPayments: order.posPayments.map((payment) => ({
          method: payment.method,
          amount: Number(payment.amount),
        })),
      })),
      movements: movements.map((mov) => ({
        type: mov.type,
        amount: Number(mov.amount),
        amountTendered: mov.amountTendered === null ? null : Number(mov.amountTendered),
        changeAmount: mov.changeAmount === null ? null : Number(mov.changeAmount),
        description: mov.description,
        createdAt: mov.createdAt,
        userName: mov.user?.name ?? null,
      })),
      hideExpected: userRole !== undefined && userRole !== 'ADMIN',
    });

    if (io) {
      io.to('loja_fisica').emit('imprimir_caixa', payload);
    }
    return payload;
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
    let isNewSale = false;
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
        const deliveryMethod = input.deliveryMethod ?? 'PICKUP';
        let shippingRuleId: string | null = null;
        let shippingCents = 0;
        let deliveryAddress: string | null = null;

        if (deliveryMethod === 'DELIVERY') {
          if (input.shippingRuleId) {
            const rule = await transaction.shippingRule.findFirst({
              where: { id: input.shippingRuleId, isActive: true },
              select: { id: true, price: true },
            });
            if (!rule) throw new AppError('Taxa de entrega selecionada indisponível.', 400);
            shippingRuleId = rule.id;
            shippingCents = toMoneyCents(rule.price.toFixed(2));
          } else if (input.shippingCost !== undefined) {
            shippingCents = toMoneyCents(input.shippingCost);
          } else {
            throw new AppError('Selecione a taxa de entrega ou informe o valor do frete.', 400);
          }
          deliveryAddress = input.deliveryAddress?.trim() || null;
        }

        const discountCents = toMoneyCents(input.discount ?? 0);
        const { subtotalCents, totalCents } = calculateSaleTotals(
          orderItems.map((item) => item.totalPriceCents),
          discountCents,
          shippingCents,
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
        const customerId = input.customer
          ? await this.customersService.upsertCustomerFromOrder(transaction, {
              name: input.customer.name ?? 'Consumidor final',
              phone: input.customer.phone,
              cpf: input.customer.cpf,
            })
          : null;

        const posFeeRules = await transaction.paymentFeeRule.findMany({
          where: { channel: 'POS', isActive: true },
        });
        const formattedFeeRules = posFeeRules.map((rule) => ({
          channel: rule.channel,
          method: rule.method,
          installments: rule.installments,
          feePercent: Number(rule.feePercent),
          fixedFee: Number(rule.fixedFee),
          isActive: rule.isActive,
        }));
        const paymentsWithFees = payments.map((payment) => {
          const matchedRule = resolveRuleForPayment(
            formattedFeeRules,
            'POS',
            payment.method,
            payment.installments,
          );
          const fee = calculatePaymentFee(payment.amountCents, matchedRule);
          return { ...payment, ...fee };
        });
        const paymentFeeTotalCents = paymentsWithFees.reduce((sum, p) => sum + p.feeCents, 0);
        const netTotalCents = Math.max(0, totalCents - paymentFeeTotalCents);

        const created = await transaction.order.create({
          data: {
            code: this.createSaleCode(),
            status: 'CONFIRMED',
            channel: 'POS',
            deliveryMethod,
            shippingRuleId,
            deliveryAddress,
            paymentMethod: legacyPaymentMethod,
            customerId,
            customerName: input.customer?.name ?? 'Consumidor final',
            customerPhone: input.customer?.phone ?? '',
            customerCpf: input.customer?.cpf ?? null,
            subtotal: centsToDecimalString(subtotalCents),
            shippingCost: centsToDecimalString(shippingCents),
            discount: centsToDecimalString(discountCents),
            total: centsToDecimalString(totalCents),
            paymentFeeTotal: centsToDecimalString(paymentFeeTotalCents),
            netTotal: centsToDecimalString(netTotalCents),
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
              create: paymentsWithFees.map((payment) => ({
                method: payment.method,
                amount: centsToDecimalString(payment.amountCents),
                amountTendered:
                  payment.tenderedCents === null
                    ? null
                    : centsToDecimalString(payment.tenderedCents),
                changeAmount: centsToDecimalString(payment.changeCents),
                installments: payment.installments,
                authorizationCode: payment.authorizationCode ?? null,
                feePercent: payment.feePercent.toFixed(4),
                feeAmount: centsToDecimalString(payment.feeCents),
                netAmount: centsToDecimalString(payment.netCents),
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
        isNewSale = true;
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
    if (isNewSale && sale.deliveryMethod === 'DELIVERY' && io) {
      const methodLabels: Record<string, string> = {
        CASH: 'DINHEIRO',
        PIX: 'PIX',
        DEBIT_CARD: 'DÉBITO',
        CREDIT_CARD: 'CRÉDITO',
      };
      const paymentLabel =
        sale.posPayments
          .map((p) => methodLabels[p.method] ?? p.method)
          .filter((value, index, arr) => arr.indexOf(value) === index)
          .join(' + ') || 'PDV';
      io.to('loja_fisica').emit(
        'imprimir_cupom',
        orderPrintEvent(sale, { paid: true, method: paymentLabel }),
      );
    }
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

  private async loadSessionOrdersMap(sessionIds: string[]) {
    const map = new Map<string, CashPrintOrderSummary[]>();
    if (sessionIds.length === 0) return map;

    const rows = await prisma.order.findMany({
      where: { cashSessionId: { in: sessionIds } },
      select: {
        cashSessionId: true,
        status: true,
        subtotal: true,
        shippingCost: true,
        discount: true,
        total: true,
        paymentFeeTotal: true,
        netTotal: true,
        items: { select: { quantity: true } },
        posPayments: { select: { method: true, amount: true } },
      },
    });

    for (const row of rows) {
      if (!row.cashSessionId) continue;
      const list = map.get(row.cashSessionId) ?? [];
      list.push({
        status: row.status,
        subtotal: Number(row.subtotal),
        shippingCost: Number(row.shippingCost),
        discount: Number(row.discount),
        total: Number(row.total),
        paymentFeeTotal: Number(row.paymentFeeTotal),
        netTotal: Number(row.netTotal),
        itemsCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
        posPayments: row.posPayments.map((payment) => ({
          method: payment.method,
          amount: Number(payment.amount),
        })),
      });
      map.set(row.cashSessionId, list);
    }

    return map;
  }

  private formatSession(
    session: SessionWithSummaryData,
    options?: { hideExpected?: boolean; orders?: CashPrintOrderSummary[] },
  ) {
    const totals = { supplies: 0, withdrawals: 0, cashSales: 0, refunds: 0, adjustments: 0 };
    for (const movement of session.movements) {
      const amount = toMoneyCents(movement.amount.toFixed(2));
      if (movement.type === 'SUPPLY') totals.supplies += amount;
      else if (movement.type === 'WITHDRAWAL') totals.withdrawals += amount;
      else if (movement.type === 'CASH_SALE') totals.cashSales += amount;
      else if (movement.type === 'REFUND') totals.refunds += amount;
      else totals.adjustments += amount;
    }
    const hideExpected = options?.hideExpected === true;
    const salesSummary =
      !hideExpected && options?.orders
        ? (() => {
            const stats = summarizeCashSessionOrders(
              options.orders,
              session.movements.map((mov) => ({
                type: mov.type,
                amount: Number(mov.amount),
                changeAmount: mov.changeAmount === null ? null : Number(mov.changeAmount),
                createdAt: mov.createdAt,
              })),
            );
            return {
              ordersCount: stats.resumoVendas.quantidadeVendas,
              cancelledCount: stats.resumoVendas.vendasCanceladas,
              itemsCount: stats.resumoVendas.itensVendidos,
              subtotal: stats.resumoVendas.subtotalVendas,
              discount: stats.resumoVendas.descontos,
              shipping: stats.resumoVendas.fretes,
              grossTotal: stats.resumoVendas.totalBruto,
              paymentFees: stats.resumoVendas.taxasPagamento,
              netTotal: stats.resumoVendas.totalLiquido,
              cashChangeTotal: stats.resumoVendas.trocoTotalDinheiro,
              byMethod: {
                cash: stats.vendasPorForma.dinheiro,
                pix: stats.vendasPorForma.pix,
                debit: stats.vendasPorForma.debito,
                credit: stats.vendasPorForma.credito,
              },
            };
          })()
        : null;
    return {
      id: session.id,
      status: session.status,
      openingBalance: Number(session.openingBalance),
      expectedBalance: hideExpected
        ? null
        : session.expectedBalance === null
          ? this.expectedCents(session) / 100
          : Number(session.expectedBalance),
      countedBalance: session.countedBalance === null ? null : Number(session.countedBalance),
      difference: hideExpected
        ? null
        : session.difference === null
          ? null
          : Number(session.difference),
      countedBreakdown: session.countedBreakdown ?? null,
      paymentConference: hideExpected ? null : (session.paymentConference ?? null),
      blindClose: hideExpected,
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
      ...(salesSummary ? { salesSummary } : {}),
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
        paymentFeeTotal: Number(sale.paymentFeeTotal),
        netTotal: Number(sale.netTotal),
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
          feePercent: Number(payment.feePercent),
          feeAmount: Number(payment.feeAmount),
          netAmount: Number(payment.netAmount),
        })),
      },
      session: session ? this.formatSession(session) : null,
    };
  }

  private assertSamePayload(sale: PosSale, input: CreateSaleBody) {
    const deliveryMethod = input.deliveryMethod ?? 'PICKUP';
    const requested = {
      customerName: input.customer?.name ?? 'Consumidor final',
      customerPhone: input.customer?.phone ?? '',
      customerCpf: input.customer?.cpf ?? null,
      deliveryMethod,
      shippingRuleId: deliveryMethod === 'DELIVERY' ? (input.shippingRuleId ?? null) : null,
      shippingCost:
        deliveryMethod === 'PICKUP'
          ? 0
          : input.shippingRuleId
            ? toMoneyCents(sale.shippingCost.toFixed(2))
            : toMoneyCents(input.shippingCost ?? 0),
      deliveryAddress: deliveryMethod === 'DELIVERY' ? input.deliveryAddress?.trim() || null : null,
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
      deliveryMethod: sale.deliveryMethod ?? 'PICKUP',
      shippingRuleId: sale.shippingRuleId ?? null,
      shippingCost: toMoneyCents(sale.shippingCost.toFixed(2)),
      deliveryAddress: sale.deliveryAddress ?? null,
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
