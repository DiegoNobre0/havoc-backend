import crypto from 'crypto';
import { ParsedMessage, WebhookMessagePayload } from './whatsappWebhook.types.js';
import { redis } from '../../shared/redis/redis.js';
import { whatsappQueue } from '../../shared/worker/whatsapp.queue.js';

export class WhatsAppWebhookService {
  // ─── 1. Verificação de Token e Assinatura ──────────────────
  verifyToken(mode: string, token: string, challenge: string) {
    const verifyToken =
      process.env.WHATSAPP_VERIFY_TOKEN ||
      (process.env.NODE_ENV === 'production' ? '' : 'havoc_suplementos_2026');
    if (verifyToken && mode === 'subscribe' && token === verifyToken) return challenge;
    throw new Error('Verification failed');
  }

  verifySignature(signature: string | undefined, rawBody: string) {
    const appSecret = process.env.META_APP_SECRET;
    if (!appSecret) {
      if (process.env.NODE_ENV === 'production') {
        console.error('🚨 META_APP_SECRET não configurado em produção. Rejeitando webhook.');
        return false;
      }
      console.warn('⚠️ META_APP_SECRET não configurado. Pulando validação.');
      return true;
    }
    if (!signature || !signature.startsWith('sha256=')) {
      return false;
    }
    const expectedHash = crypto
      .createHmac('sha256', appSecret)
      .update(rawBody, 'utf8')
      .digest('hex');
    const expected = Buffer.from(`sha256=${expectedHash}`, 'utf8');
    const received = Buffer.from(signature, 'utf8');
    if (received.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(received, expected);
  }

  // ─── 2. Fluxo Principal ────────────────────────────────────
  async processWebhook(body: any) {
    try {
      const entry = body.entry?.[0];
      const changes = entry?.changes?.[0];
      const value = changes?.value;
      const messageData = value?.messages?.[0] as WebhookMessagePayload;
      const statusesData = value?.statuses?.[0];
      const businessPhoneNumber = value?.metadata?.display_phone_number;

      // 👉 EXTRAINDO O NOME DO CLIENTE DO PAYLOAD DA META
      const contactData = value?.contacts?.[0];
      const customerName = contactData?.profile?.name || 'Cliente';

      // Ignora eventos de status (lido/entregue)
      if (statusesData) return;
      if (!messageData || !businessPhoneNumber) return;

      // Deduplicação atômica
      const dedupe = await redis.set(`processed_msg:${messageData.id}`, '1', 'EX', 300, 'NX');
      if (!dedupe) {
        console.log(`[Webhook] ⚠️ Duplicata ignorada: ${messageData.id}`);
        return;
      }

      // Adicionamos o nome como parâmetro na função de parser
      const parsedMessage = this.parseMessage(messageData, customerName);

      // Detecta clique em botão interativo
      const interactiveData: any = messageData?.interactive;
      if (interactiveData?.type === 'button_reply') {
        const buttonId = interactiveData.button_reply.id as string;

        // ✅ DEDUPE DE BOTÃO: evita duplo clique no mesmo botão
        const buttonDedupeKey = `btn_dedupe:${parsedMessage.phone}:${buttonId}`;
        const alreadyClicked = await redis.set(buttonDedupeKey, '1', 'EX', 60, 'NX');
        if (!alreadyClicked) {
          console.log(`[Webhook] ⚠️ Clique duplo ignorado: ${buttonId}`);
          return;
        }

        await whatsappQueue.add('process-chat-message', {
          sessionKey: parsedMessage.phone,
          customerName: parsedMessage.customerName,
          message: {
            ...parsedMessage,
            type: 'text',
            content: buttonId.startsWith('CONFIRM_YES:')
              ? `[PRODUTO_CONFIRMADO] ${buttonId.replace('CONFIRM_YES:', '')}`
              : buttonId.startsWith('CONFIRM_CHECKOUT')
                ? '[FINALIZAR_PEDIDO] Cliente quer finalizar agora.'
                : buttonId.startsWith('VER_SUGESTAO_')
                  ? `[VER_SUGESTAO] ${buttonId.replace('VER_SUGESTAO_', '')}`
                  : // 👇 NOVOS BOTÕES DE CONFIRMAÇÃO DE RESUMO 👇
                    buttonId === 'CONFIRM_FINAL_YES'
                    ? '[GERAR_CHECKOUT_AGORA] Sim, tudo certo!'
                    : buttonId === 'CONFIRM_FINAL_NO'
                      ? 'Não, quero alterar meu pedido.'
                      : 'Quero ver outras opções',
          },
        });
        return;
      }

      // Mensagem normal → fila
      await whatsappQueue.add('process-chat-message', {
        sessionKey: parsedMessage.phone,
        customerName: parsedMessage.customerName, // 👉 Nome indo pra fila!
        message: parsedMessage,
      });
    } catch (error) {
      console.error('[Webhook Process Error]:', error);
    }
  }

  // ─── 3. Parser Universal ───────────────────────────────────
  // Recebe o nome e adiciona no retorno
  private parseMessage(msg: WebhookMessagePayload, customerName: string): ParsedMessage {
    const cleanPhone = msg.from.replace(/\D/g, '');

    let content = '';

    switch (msg.type) {
      case 'text':
        content = msg.text?.body || '';

        // 🛡️ FILTRO ANTI-LIXO DA META API
        // Se o conteúdo for puramente um número gigante (mais de 6 dígitos), é a Meta mandando ID de evento. Ignorar.
        if (/^\d{6,}$/.test(content.trim())) {
          console.log(`[Webhook] 🗑️ Lixo da Meta ignorado: ${content}`);
          content = ''; // Limpa para a IA não receber
        }
        break;
      case 'audio':
        content = msg.audio?.id || '';
        break;
      case 'image':
        content = msg.image?.id || '';
        break;
      case 'interactive':
        if (msg.interactive?.type === 'button_reply') {
          content = msg.interactive.button_reply?.id || '';
        } else if (msg.interactive?.type === 'list_reply') {
          content = msg.interactive.list_reply?.id || '';
        }
        break;
      default:
        content = '[Tipo de mensagem não suportado]';
        msg.type = 'unknown';
    }

    // 🔥 A MÁGICA DOS ANÚNCIOS AQUI 🔥
    // Se a mensagem veio com o objeto 'referral', o cliente clicou num anúncio!
    if (msg.referral && msg.referral.headline) {
      const tituloAnuncio = msg.referral.headline;
      const corpoAnuncio = msg.referral.body || '';

      console.log(`[Webhook] 🎯 Lead de Anúncio detectado! Produto: ${tituloAnuncio}`);

      // Injetamos a tag invisível para a Carol ativar o "Modo Vendedora de Anúncio"
      content = `${content}\n\n[SISTEMA: O cliente acabou de clicar em um anúncio do produto: "${tituloAnuncio} - ${corpoAnuncio}". ATIVE O COMPORTAMENTO DE CLIENTES DE ANÚNCIOS: Receba-o com muita energia e puxe o assunto diretamente para mostrar as opções e detalhes desse produto específico, sem fazer perguntas genéricas do funil!]`;
    }

    return {
      messageId: msg.id,
      phone: cleanPhone,
      customerName, // 👉 Retorna o nome aqui
      type: msg.type,
      content,
      raw_payload: msg,
    };
  }
}
