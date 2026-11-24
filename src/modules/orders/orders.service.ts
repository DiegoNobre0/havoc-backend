import { FiscalDocumentStatus, OrderStatus } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { WHATSAPP_TEMPLATES } from '../../integrations/whatsapp/whatsapp.templates.js';
import { AppError } from '../../shared/errors/AppError.js';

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
}
