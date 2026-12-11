import { FiscalDocumentStatus, OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { WHATSAPP_TEMPLATES } from '../../integrations/whatsapp/whatsapp.templates.js';
import { AppError } from '../../shared/errors/AppError.js';
import type { SoldProductsQuery } from './orders.schemas.js';
import {
  aggregateSoldProducts,
  allocateProportionally,
  extractOrderPayments,
  roundMoney,
  type NormalizedPaymentMethod,
  type SoldItemReportRow,
} from './sales-report.utils.js';

export function assertOrderFiscalTransitionAllowed(
  targetStatus: OrderStatus,
  fiscalStatus: FiscalDocumentStatus | null | undefined,
) {
  if (isOrderFiscalTransitionBlocked(targetStatus, fiscalStatus)) {
    throw new AppError('Cancele a NFC-e autorizada antes de cancelar ou reembolsar o pedido.', 409);
  }
}

export function isOrderFiscalTransitionBlocked(
  targetStatus: OrderStatus,
  fiscalStatus: FiscalDocumentStatus | null | undefined,
) {
  const protectedTransitions: OrderStatus[] = [OrderStatus.CANCELLED, OrderStatus.REFUNDED];
  return (
    protectedTransitions.includes(targetStatus) && fiscalStatus === FiscalDocumentStatus.AUTHORIZED
  );
}

export class OrderService {
  // 1. Lista os pedidos com paginação e busca
  // 1. Lista os pedidos com paginação e busca
  async listOrders(page: number, limit: number, search?: string, status?: any) {
    // 🔥 FORÇANDO A CONVERSÃO PARA NÚMERO (O Prisma exige que seja Int)
    const take = Number(limit) || 10;
    const skip = (Number(page) - 1) * take;
    const where: any = {};

    if (status) {
      where.status = status;
    }

    if (search) {
      where.OR = [
        { code: { contains: search, mode: 'insensitive' } },
        // Se a sua tabela User não tiver a coluna 'phone', você pode apagar a linha abaixo!
        { user: { phone: { contains: search } } },
        { user: { name: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          payment: true,
          // 👉 ADICIONE ESTE BLOCO PARA TRAZER OS ITENS E OS NOMES DOS PRODUTOS
          items: {
            include: {
              product: { select: { name: true } },
              kit: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    return {
      data: orders,
      meta: { total, page: Number(page), limit: take, totalPages: Math.ceil(total / take) },
    };
  }

  // 2. Traz todos os detalhes do pedido para abrir na tela
  async getOrderById(id: string) {
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        user: true,
        payment: true,
        shippingRule: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
        items: {
          include: {
            product: { select: { name: true, imageUrl: true } },
            kit: { select: { name: true, imageUrl: true } },
          },
        },
      },
    });

    if (!order) throw new Error('Pedido não encontrado.');
    return order;
  }

  // 3. Atualiza o status, gera o log automático e dispara notificações no WhatsApp
  async updateStatus(id: string, status: OrderStatus, note?: string) {
    const order = await prisma.$transaction(async (tx) => {
      const current = await tx.order.findUnique({
        where: { id },
        select: { fiscalDocument: { select: { status: true } } },
      });
      if (!current) throw new AppError('Pedido não encontrado.', 404);
      assertOrderFiscalTransitionAllowed(status, current.fiscalDocument?.status);

      return tx.order.update({
        where: { id },
        data: {
          status,
          statusHistory: {
            create: {
              status,
              note: note || `Status alterado manualmente para ${status}`,
            },
          },
        },
      });
    });

    // 🔥 2. SINCRONIZAÇÃO E NOTIFICAÇÕES VIA WHATSAPP 🔥
    try {
      if (order.customerPhone) {
        // Importação dinâmica para evitar dependência circular
        const ChatbotService = (await import('../chatbot/chatbot.service.js')).ChatbotService;
        const WhatsAppService = (
          await import('../../integrations/whatsapp/whatsappIntegration.service.js')
        ).WhatsAppIntegrationService;

        const chatbotService = new ChatbotService();
        const whatsapp = new WhatsAppService();

        const primeiroNome = order.customerName.split(' ')[0];
        const isDelivery = !!order.deliveryAddress;
        let mensagemAutomativa = '';
        let templateName = '';

        if (status === 'CONFIRMED') {
          templateName = WHATSAPP_TEMPLATES.paymentConfirmed;
          if (isDelivery) {
            mensagemAutomativa = `✅ *PAGAMENTO CONFIRMADO!*\nUhull, ${primeiroNome}! Recebemos o seu pagamento do pedido *#${order.code}*. Ele já vai descer pra equipe separar e mandar pra você! 🚀`;
          } else {
            mensagemAutomativa = `✅ *PAGAMENTO CONFIRMADO!*\nMaravilha, ${primeiroNome}! O pagamento do seu pedido *#${order.code}* caiu certinho. Ele já vai descer pra equipe preparar sua retirada! 🚀`;
          }
        } else if (status === 'PROCESSING') {
          templateName = WHATSAPP_TEMPLATES.orderProcessing;
          if (isDelivery) {
            mensagemAutomativa = `📦 Olá, ${primeiroNome}! O seu pedido *#${order.code}* acabou de ir para a fila de preparo. Logo mais ele sai para entrega! 🛵`;
          } else {
            mensagemAutomativa = `📦 Olá, ${primeiroNome}! O seu pedido *#${order.code}* já está sendo preparado. Avisaremos assim que estiver pronto para retirada! 🏃‍♂️`;
          }
        } else if (status === 'SHIPPED') {
          // Pedido saiu para entrega ou está pronto para retirar
          if (isDelivery) {
            templateName = WHATSAPP_TEMPLATES.orderShipped;
            mensagemAutomativa = `🛵 *SAIU PARA ENTREGA!*\nO motoboy já está a caminho com o seu pedido *#${order.code}*. Fique de olho aí! 👀`;
          } else {
            templateName = WHATSAPP_TEMPLATES.orderReadyForPickup;
            mensagemAutomativa = `✅ *PRONTINHO!*\nO seu pedido *#${order.code}* já está pronto e aguardando você aqui na loja. Pode vir retirar! 🛍️`;
          }
        }

        // Dispara a mensagem se o status bater com alguma das regras acima
        if (mensagemAutomativa) {
          const result = templateName
            ? await whatsapp.sendTemplateMessage(order.customerPhone, templateName, [
                primeiroNome,
                order.code,
              ])
            : await whatsapp.sendTextMessage(order.customerPhone, mensagemAutomativa);
          if (!result.sent) {
            console.error(`[WhatsApp] Falha na notificação ${status}: ${result.error}`);
            return order;
          }

          // Salva essa mensagem do "Sistema" no histórico do chat para o atendente ver que foi enviado
          const session = await prisma.chatSession.findUnique({
            where: { sessionKey: order.customerPhone },
          });
          if (session) {
            await prisma.chatMessage.create({
              data: {
                sessionId: session.id,
                role: 'ASSISTANT',
                content: `[Rastreio Automático] ${mensagemAutomativa}`,
              },
            });
          }
        }

        // 👉 FINALIZAÇÃO DA SESSÃO (Amnésia da IA)
        let novoStatusChat: 'FINALIZADO' | 'CANCELADO' | null = null;
        if (status === 'DELIVERED') novoStatusChat = 'FINALIZADO';
        if (status === 'CANCELLED') novoStatusChat = 'CANCELADO';

        if (novoStatusChat) {
          const session = await prisma.chatSession.findUnique({
            where: { sessionKey: order.customerPhone },
          });
          if (session && session.status !== 'FINALIZADO' && session.status !== 'CANCELADO') {
            await chatbotService.updateSessionStatus(order.customerPhone, novoStatusChat);
            console.log(`[Sync] 🔄 Status do chat sincronizado para ${novoStatusChat}`);
          }
        }
      }
    } catch (error) {
      console.error(
        '[Sync Error] ⚠️ Erro ao sincronizar notificações do Kanban com WhatsApp:',
        error,
      );
    }

    return order;
  }

  async getSoldProductsReport(query: SoldProductsQuery) {
    const validStatuses: OrderStatus[] = ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED'];
    const where: Prisma.OrderWhereInput = { deletedAt: null };

    if (query.status === 'VALID') {
      where.status = { in: validStatuses };
    } else if (query.status !== 'ALL') {
      where.status = query.status as OrderStatus;
    }

    if (query.channel) {
      where.channel = query.channel;
    }
    if (query.deliveryMethod) {
      where.deliveryMethod = query.deliveryMethod;
    }
    if (query.sellerId) {
      where.userId = query.sellerId;
    }
    if (query.startDate || query.endDate) {
      where.createdAt = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: new Date(query.endDate) } : {}),
      };
    }

    const search = query.search?.trim().toLowerCase() ?? '';

    const [orders, sellers] = await Promise.all([
      prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, name: true } },
          payment: { select: { method: true, amount: true } },
          posPayments: {
            select: { method: true, amount: true, installments: true },
            orderBy: { createdAt: 'asc' },
          },
          fiscalDocument: {
            select: { status: true, number: true, series: true },
          },
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  brand: true,
                  sku: true,
                  stock: true,
                  cost_price: true,
                  categories: { select: { name: true }, take: 1 },
                  barcodes: { where: { isPrimary: true }, select: { code: true }, take: 1 },
                },
              },
              kit: {
                select: {
                  id: true,
                  name: true,
                  items: {
                    select: {
                      quantity: true,
                      product: { select: { cost_price: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.user.findMany({
        where: { deletedAt: null, role: { in: ['ADMIN', 'OPERADOR'] } },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const itemRows: SoldItemReportRow[] = [];
    const matchedOrderIds = new Set<string>();
    const byPaymentMethod: Record<NormalizedPaymentMethod, number> = {
      CASH: 0,
      PIX: 0,
      DEBIT_CARD: 0,
      CREDIT_CARD: 0,
    };
    const byChannel = { POS: 0, STOREFRONT: 0 };

    let ordersTotal = 0;
    let ordersShippingTotal = 0;
    let ordersDiscountTotal = 0;
    let ordersFeesTotal = 0;
    let ordersNetAfterFees = 0;

    for (const order of orders) {
      const normalizedPayments = extractOrderPayments({
        channel: order.channel,
        paymentMethod: order.paymentMethod,
        total: Number(order.total),
        payment: order.payment
          ? { method: order.payment.method, amount: Number(order.payment.amount) }
          : null,
        posPayments: order.posPayments.map((p) => ({
          method: p.method,
          amount: Number(p.amount),
          installments: p.installments,
        })),
      });

      const orderPaymentMethods = normalizedPayments.map((p) => p.method);
      if (query.paymentMethod && !orderPaymentMethods.includes(query.paymentMethod)) {
        continue;
      }

      const paymentSummary = normalizedPayments
        .map((p) =>
          normalizedPayments.length > 1
            ? `${p.label} (R$ ${p.amount.toFixed(2).replace('.', ',')})`
            : p.label,
        )
        .join(' + ');

      const itemGrossTotals = order.items.map((item) => Number(item.totalPrice));
      const allocatedDiscounts = allocateProportionally(Number(order.discount), itemGrossTotals);
      const sellerName =
        order.user?.name || (order.channel === 'STOREFRONT' ? 'Loja Online' : 'Operador');

      const orderMatchesSearch =
        !search ||
        order.code.toLowerCase().includes(search) ||
        order.customerName.toLowerCase().includes(search) ||
        order.customerPhone.toLowerCase().includes(search) ||
        (order.customerCpf ?? '').toLowerCase().includes(search);

      let anyItemMatchedInOrder = false;

      order.items.forEach((item, index) => {
        const isKit = Boolean(item.kitId && !item.productId);
        const itemName = item.product?.name ?? item.kit?.name ?? item.fiscalDescription ?? 'Item';
        const brand = item.product?.brand ?? null;
        const sku = item.product?.sku ?? (isKit ? 'KIT' : null);
        const barcode = item.product?.barcodes[0]?.code ?? item.fiscalGtin ?? null;
        const category = item.product?.categories[0]?.name ?? (isKit ? 'Kit' : null);
        const currentStock = item.product ? item.product.stock : null;

        const itemMatchesSearch =
          orderMatchesSearch ||
          itemName.toLowerCase().includes(search) ||
          (brand ?? '').toLowerCase().includes(search) ||
          (sku ?? '').toLowerCase().includes(search) ||
          (barcode ?? '').toLowerCase().includes(search);

        if (!itemMatchesSearch) return;

        anyItemMatchedInOrder = true;
        const grossTotal = roundMoney(Number(item.totalPrice));
        const discountAllocated = roundMoney(allocatedDiscounts[index] ?? 0);
        const netRevenue = roundMoney(Math.max(0, grossTotal - discountAllocated));

        let unitCost: number | null = null;
        if (item.product?.cost_price !== null && item.product?.cost_price !== undefined) {
          unitCost = roundMoney(Number(item.product.cost_price));
        } else if (isKit && item.kit?.items.length) {
          const allCosted = item.kit.items.every(
            (ki) => ki.product.cost_price !== null && ki.product.cost_price !== undefined,
          );
          if (allCosted) {
            unitCost = roundMoney(
              item.kit.items.reduce(
                (sum, ki) => sum + ki.quantity * Number(ki.product.cost_price),
                0,
              ),
            );
          }
        }

        const totalCost = unitCost !== null ? roundMoney(unitCost * item.quantity) : null;
        const profit = totalCost !== null ? roundMoney(netRevenue - totalCost) : null;
        const marginPercent =
          profit !== null && netRevenue > 0 ? roundMoney((profit / netRevenue) * 100) : null;

        itemRows.push({
          id: item.id,
          orderId: order.id,
          orderCode: order.code,
          soldAt: order.createdAt.toISOString(),
          channel: order.channel,
          deliveryMethod:
            order.deliveryMethod ?? (order.deliveryAddress?.trim() ? 'DELIVERY' : 'PICKUP'),
          orderStatus: order.status,
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerCpf: order.customerCpf,
          sellerId: order.userId,
          sellerName,
          type: isKit ? 'kit' : 'product',
          itemId: item.productId ?? item.kitId,
          itemName,
          brand,
          sku,
          barcode,
          category,
          currentStock,
          quantity: item.quantity,
          unitPrice: roundMoney(Number(item.unitPrice)),
          grossTotal,
          discountAllocated,
          netRevenue,
          unitCost,
          totalCost,
          profit,
          marginPercent,
          paymentSummary,
          paymentMethods: orderPaymentMethods,
          fiscalStatus: order.fiscalDocument?.status ?? null,
          fiscalNumber: order.fiscalDocument?.number ?? null,
          fiscalSeries: order.fiscalDocument?.series ?? null,
        });
      });

      if (anyItemMatchedInOrder) {
        matchedOrderIds.add(order.id);
        const orderTotalNum = roundMoney(Number(order.total));
        ordersTotal = roundMoney(ordersTotal + orderTotalNum);
        ordersShippingTotal = roundMoney(ordersShippingTotal + Number(order.shippingCost));
        ordersDiscountTotal = roundMoney(ordersDiscountTotal + Number(order.discount));
        ordersFeesTotal = roundMoney(ordersFeesTotal + Number(order.paymentFeeTotal));
        ordersNetAfterFees = roundMoney(ordersNetAfterFees + Number(order.netTotal));
        if (order.channel === 'POS') byChannel.POS = roundMoney(byChannel.POS + orderTotalNum);
        else byChannel.STOREFRONT = roundMoney(byChannel.STOREFRONT + orderTotalNum);
        for (const pay of normalizedPayments) {
          byPaymentMethod[pay.method] = roundMoney(byPaymentMethod[pay.method] + pay.amount);
        }
      }
    }

    const totalUnits = itemRows.reduce((sum, row) => sum + row.quantity, 0);
    const itemsGrossTotal = roundMoney(itemRows.reduce((sum, row) => sum + row.grossTotal, 0));
    const itemsNetTotal = roundMoney(itemRows.reduce((sum, row) => sum + row.netRevenue, 0));

    let costedRevenueTotal = 0;
    let estimatedCostTotal = 0;
    let costCoverageCount = 0;
    for (const row of itemRows) {
      if (row.totalCost !== null) {
        costedRevenueTotal = roundMoney(costedRevenueTotal + row.netRevenue);
        estimatedCostTotal = roundMoney(estimatedCostTotal + row.totalCost);
        costCoverageCount += 1;
      }
    }
    const estimatedProfitTotal = roundMoney(costedRevenueTotal - estimatedCostTotal);
    const estimatedMarginPercent =
      costedRevenueTotal > 0 ? roundMoney((estimatedProfitTotal / costedRevenueTotal) * 100) : 0;

    const aggregatedProducts = aggregateSoldProducts(itemRows);
    const totalRecords = query.view === 'products' ? aggregatedProducts.length : itemRows.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / query.limit));
    const page = Math.min(query.page, totalPages);
    const skip = (page - 1) * query.limit;

    return {
      view: query.view,
      data:
        query.view === 'products'
          ? aggregatedProducts.slice(skip, skip + query.limit)
          : itemRows.slice(skip, skip + query.limit),
      meta: {
        total: totalRecords,
        page,
        limit: query.limit,
        totalPages,
      },
      summary: {
        totalOrders: matchedOrderIds.size,
        totalUnits,
        totalItemLines: itemRows.length,
        distinctProducts: aggregatedProducts.length,
        itemsGrossTotal,
        itemsNetTotal,
        ordersTotal,
        ordersShippingTotal,
        ordersDiscountTotal,
        ordersFeesTotal,
        ordersNetAfterFees,
        costedRevenueTotal,
        estimatedCostTotal,
        estimatedProfitTotal,
        estimatedMarginPercent,
        costCoverageCount,
        byPaymentMethod,
        byChannel,
      },
      sellers,
    };
  }
}
