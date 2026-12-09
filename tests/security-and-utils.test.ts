import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { WhatsAppWebhookService } from '../src/modules/whatsappWebhook/whatsAppWebhook.service.js';
import { createCheckoutToken, isValidCheckoutToken } from '../src/shared/checkout-token.js';
import { resolveCorsOrigin } from '../src/shared/cors.js';
import { canOperatorAccess } from '../src/shared/middlewares/operator-access.js';
import { deleteKeysByPattern, redis, type ScanDeleteRedisClient } from '../src/shared/redis/redis.js';
import { isValidPrintBotToken } from '../src/shared/socket/socket.js';
import { whatsappQueue } from '../src/shared/worker/whatsapp.queue.js';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_META_APP_SECRET = process.env.META_APP_SECRET;

function restoreEnv() {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;

  if (ORIGINAL_META_APP_SECRET === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = ORIGINAL_META_APP_SECRET;
}

afterEach(() => {
  restoreEnv();
});

after(async () => {
  await Promise.race([
    whatsappQueue.close().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 200)),
  ]);
  if (redis.status === 'ready' || redis.status === 'connect') {
    await redis.quit().catch(() => redis.disconnect());
  } else {
    redis.disconnect();
  }
});

test('WhatsAppWebhookService.verifySignature valida assinatura válida, ausente, tamanho diferente e produção sem secret', () => {
  const service = new WhatsAppWebhookService();
  const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const secret = 'super-secret-meta-app-key';

  process.env.META_APP_SECRET = secret;
  const expectedHash = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');

  assert.equal(service.verifySignature(`sha256=${expectedHash}`, payload), true);
  assert.equal(service.verifySignature(undefined, payload), false);
  assert.equal(service.verifySignature('', payload), false);
  assert.equal(service.verifySignature('sha256=curta', payload), false);
  assert.equal(service.verifySignature('invalida-sem-prefixo', payload), false);

  delete process.env.META_APP_SECRET;
  process.env.NODE_ENV = 'production';
  assert.equal(service.verifySignature(undefined, payload), false);
  assert.equal(service.verifySignature(`sha256=${expectedHash}`, payload), false);
});

test('resolveCorsOrigin configura origens em dev e produção sem usar wildcard', () => {
  assert.equal(resolveCorsOrigin({ nodeEnv: 'dev' }), true);
  assert.deepEqual(
    resolveCorsOrigin({
      nodeEnv: 'dev',
      corsAllowedOrigins: 'http://localhost:4200/, https://admin.havoc.local/app',
    }),
    ['http://localhost:4200', 'https://admin.havoc.local'],
  );

  assert.deepEqual(
    resolveCorsOrigin({
      nodeEnv: 'production',
      storefrontUrl: 'https://havocsuplementos.shop/loja',
    }),
    ['https://havocsuplementos.shop'],
  );

  assert.deepEqual(
    resolveCorsOrigin({
      nodeEnv: 'production',
      storefrontUrl: 'https://havocsuplementos.shop',
      corsAllowedOrigins: 'https://havocsuplementos.shop/, https://painel.havocsuplementos.shop',
    }),
    ['https://havocsuplementos.shop', 'https://painel.havocsuplementos.shop'],
  );

  assert.equal(resolveCorsOrigin({ nodeEnv: 'production' }), false);
});

test('isValidPrintBotToken valida token igual, rejeita token diferente e tamanho diferente', () => {
  const expected = 'print-bot-secret-token-123456';

  assert.equal(isValidPrintBotToken(expected, expected), true);
  assert.equal(isValidPrintBotToken('print-bot-secret-token-999999', expected), false);
  assert.equal(isValidPrintBotToken('curto', expected), false);
  assert.equal(isValidPrintBotToken(undefined, expected), false);
  assert.equal(isValidPrintBotToken(expected, undefined), false);
});

test('createCheckoutToken e isValidCheckoutToken validam orderId e assinatura', () => {
  const secret = 'checkout-test-secret-123456';
  const orderId = '11111111-1111-4111-8111-111111111111';
  const token = createCheckoutToken(orderId, secret);

  assert.equal(isValidCheckoutToken(orderId, token, secret), true);
  assert.equal(
    isValidCheckoutToken('22222222-2222-4222-8222-222222222222', token, secret),
    false,
  );
  assert.equal(isValidCheckoutToken(orderId, `${token}tampered`, secret), false);
  assert.equal(isValidCheckoutToken(orderId, 'malformed', secret), false);
});

test('deleteKeysByPattern percorre todos os cursores via SCAN e usa UNLINK sem chamar KEYS', async () => {
  const scanCalls: Array<[string, string, string, string, number]> = [];
  const unlinkedBatches: string[][] = [];

  const mockRedis: ScanDeleteRedisClient & { keys: () => never } = {
    keys() {
      throw new Error('keys() não deve ser chamado');
    },
    async scan(cursor, matchOption, pattern, countOption, count) {
      scanCalls.push([cursor, matchOption, pattern, countOption, count]);
      if (cursor === '0') {
        return ['42', ['catalog:products:p1', 'catalog:products:p2']];
      }
      return ['0', ['catalog:products:p3']];
    },
    async unlink(...keys) {
      unlinkedBatches.push(keys);
      return keys.length;
    },
    async del() {
      throw new Error('del() não deveria ser chamado quando unlink() funciona');
    },
  };

  const deleted = await deleteKeysByPattern('catalog:products:*', mockRedis);

  assert.equal(deleted, 3);
  assert.deepEqual(scanCalls, [
    ['0', 'MATCH', 'catalog:products:*', 'COUNT', 100],
    ['42', 'MATCH', 'catalog:products:*', 'COUNT', 100],
  ]);
  assert.deepEqual(unlinkedBatches, [
    ['catalog:products:p1', 'catalog:products:p2'],
    ['catalog:products:p3'],
  ]);
});

test('canOperatorAccess libera apenas PDV, Kanban, Atendimento e auxiliares necessários e bloqueia rotas administrativas', () => {
  // Auxiliares e operação permitidos ao operador
  assert.equal(canOperatorAccess('GET', '/users/me'), true);
  assert.equal(canOperatorAccess('GET', '/catalog/products'), true);
  assert.equal(canOperatorAccess('GET', '/catalog/products/resolve/:code'), true);
  assert.equal(canOperatorAccess('GET', '/catalog/kits'), true);
  assert.equal(canOperatorAccess('GET', '/customers/lookup'), true);
  assert.equal(canOperatorAccess('GET', '/pos/session/current'), true);
  assert.equal(canOperatorAccess('GET', '/pos/shipping-rules'), true);
  assert.equal(canOperatorAccess('POST', '/pos/sales'), true);
  assert.equal(canOperatorAccess('GET', '/orders'), true);
  assert.equal(canOperatorAccess('PATCH', '/orders/:id/status'), true);
  assert.equal(canOperatorAccess('GET', '/chatbot/sessions'), true);
  assert.equal(canOperatorAccess('POST', '/fiscal/orders/:orderId/issue'), true);

  // Rotas bloqueadas reportadas no QA-01 + admin
  assert.equal(canOperatorAccess('GET', '/dashboard/summary'), false);
  assert.equal(canOperatorAccess('GET', '/customers'), false);
  assert.equal(canOperatorAccess('GET', '/customers/:id'), false);
  assert.equal(canOperatorAccess('GET', '/users'), false);
  assert.equal(canOperatorAccess('GET', '/pos/sessions'), false);
  assert.equal(canOperatorAccess('GET', '/fiscal/documents'), false);
  assert.equal(canOperatorAccess('GET', '/fiscal/summary'), false);
  assert.equal(canOperatorAccess('GET', '/fiscal/settings'), false);
  assert.equal(canOperatorAccess('POST', '/fiscal/orders/:orderId/cancel'), false);
  assert.equal(canOperatorAccess('GET', '/exchanges'), false);
  assert.equal(canOperatorAccess('GET', '/payment-fees'), false);
});
