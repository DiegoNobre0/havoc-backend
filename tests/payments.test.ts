import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mapMercadoPagoStatus,
  mercadoPagoPaymentId,
  normalizeMercadoPagoWebhook,
} from '../src/modules/payments/payments.utils.js';
import { newOrderEvent, orderPrintEvent } from '../src/shared/order-events.js';
import { WHATSAPP_TEMPLATES } from '../src/integrations/whatsapp/whatsapp.templates.js';
import {
  applyPaidPaymentStock,
  decrementOrderStock,
  orderStockRequirements,
} from '../src/modules/payments/payments.inventory.js';

test('maps every relevant Mercado Pago state to the local payment state', () => {
  assert.equal(mapMercadoPagoStatus('approved'), 'PAID');
  assert.equal(mapMercadoPagoStatus('pending'), 'PENDING');
  assert.equal(mapMercadoPagoStatus('in_process'), 'PENDING');
  assert.equal(mapMercadoPagoStatus('rejected'), 'FAILED');
  assert.equal(mapMercadoPagoStatus('cancelled', 'expired'), 'EXPIRED');
  assert.equal(mapMercadoPagoStatus('refunded'), 'REFUNDED');
  assert.equal(mapMercadoPagoStatus('charged_back'), 'REFUNDED');
  assert.equal(mapMercadoPagoStatus('unknown'), null);
});

test('normalizes body and query-only Mercado Pago notifications', () => {
  assert.deepEqual(
    normalizeMercadoPagoWebhook({ action: 'payment.updated', data: { id: 123 } }, {}),
    { action: 'payment.updated', type: 'payment.updated', data: { id: '123' } },
  );
  assert.deepEqual(
    normalizeMercadoPagoWebhook(null, { type: 'payment', 'data.id': '456' }),
    { type: 'payment', data: { id: '456' } },
  );
  assert.deepEqual(
    normalizeMercadoPagoWebhook(
      { topic: 'payment', resource: 'https://api.mercadopago.com/v1/payments/789' },
      {},
    ),
    {
      topic: 'payment',
      resource: 'https://api.mercadopago.com/v1/payments/789',
      type: 'payment',
      data: { id: '789' },
    },
  );
  assert.equal(normalizeMercadoPagoWebhook({}, { type: 'merchant_order', id: '1' }), null);
  assert.equal(mercadoPagoPaymentId('https://api.mercadopago.com/v1/payments/789'), '789');
});

test('builds real-time order and print payloads with the correct payment state', () => {
  const order = {
    id: 'order-1',
    code: 'HAV-123',
    status: 'CONFIRMED',
    customerName: 'Cliente Teste',
    customerPhone: '5571999999999',
    deliveryAddress: null,
    total: '149.90',
    items: [
      { quantity: 2, product: { name: 'Creatina 300g' }, kit: null },
      { quantity: 1, product: null, kit: { name: 'Kit Massa' } },
    ],
  };

  assert.deepEqual(newOrderEvent(order), {
    id: 'order-1',
    code: 'HAV-123',
    customer: 'Cliente Teste',
    total: 149.9,
    status: 'CONFIRMED',
  });
  const print = orderPrintEvent(order, { paid: false, method: 'DINHEIRO' });
  assert.equal(print.pago, false);
  assert.equal(print.pagamento, 'DINHEIRO');
  assert.equal(print.endereco, '>>> RETIRADA BALCÃO <<<');
  assert.deepEqual(print.itens, ['2x Creatina 300g', '1x Kit Massa']);
  assert.equal(print.tipoEntrega, 'PICKUP');
  assert.equal(print.frete, 0);

  const delivery = orderPrintEvent(
    {
      ...order,
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Rua A, 10 - Gleba A',
      customerCpf: '52998224725',
      subtotal: '141.90',
      shippingCost: '8.00',
      discount: '0.00',
      total: '149.90',
    },
    { paid: true, method: 'PIX' },
  );
  assert.equal(delivery.tipoEntrega, 'DELIVERY');
  assert.equal(delivery.endereco, 'Rua A, 10 - Gleba A');
  assert.equal(delivery.frete, 8);
  assert.equal(delivery.subtotal, 141.9);
  assert.equal(delivery.cpfCnpj, '52998224725');
});

test('keeps approved WhatsApp template names in code', () => {
  assert.deepEqual(WHATSAPP_TEMPLATES, {
    paymentConfirmed: 'pagamento_confirmado',
    orderProcessing: 'pedido_em_preparacao',
    orderShipped: 'pedido_saiu_entrega',
    orderReadyForPickup: 'pedido_pronto_retirada',
  });
});

test('calculates stock for products and expands repeated kit components', () => {
  const requirements = orderStockRequirements([
    {
      quantity: 2,
      product: { id: 'creatine', name: 'Creatina' },
      kit: null,
    },
    {
      quantity: 3,
      product: null,
      kit: {
        items: [
          { quantity: 1, product: { id: 'creatine', name: 'Creatina' } },
          { quantity: 2, product: { id: 'whey', name: 'Whey' } },
        ],
      },
    },
  ]);

  assert.deepEqual(requirements, [
    { productId: 'creatine', name: 'Creatina', quantity: 5 },
    { productId: 'whey', name: 'Whey', quantity: 6 },
  ]);
});

test('decrements stock only for the first paid confirmation', async () => {
  let paid = false;
  const balances: number[] = [];
  const movements: number[] = [];
  const transaction = {
    payment: {
      updateMany: async () => {
        if (paid) return { count: 0 };
        paid = true;
        return { count: 1 };
      },
    },
    orderItem: {
      findMany: async () => [
        { quantity: 2, product: { id: 'product-1', name: 'Creatina' }, kit: null },
      ],
    },
    product: {
      findFirst: async () => ({ id: 'product-1', stock: 5, controlsBatch: false }),
      updateMany: async ({ data }: { data: { stock: number } }) => {
        balances.push(data.stock);
        return { count: 1 };
      },
    },
    stockMovement: {
      create: async ({ data }: { data: { quantity: number } }) => {
        movements.push(data.quantity);
        return data;
      },
    },
  };

  assert.equal(
    await applyPaidPaymentStock(transaction as never, 'payment-1', 'order-1', { status: 'PAID' }),
    true,
  );
  assert.equal(
    await applyPaidPaymentStock(transaction as never, 'payment-1', 'order-1', { status: 'PAID' }),
    false,
  );
  assert.deepEqual(balances, [3]);
  assert.deepEqual(movements, [2]);
});

test('records the sale atomically even when concurrent orders consumed the remaining stock', async () => {
  const balances: number[] = [];
  const transaction = {
    orderItem: {
      findMany: async () => [
        { quantity: 2, product: { id: 'product-1', name: 'Creatina' }, kit: null },
      ],
    },
    product: {
      findFirst: async () => ({ id: 'product-1', stock: 1, controlsBatch: false }),
      updateMany: async ({ data }: { data: { stock: number } }) => {
        balances.push(data.stock);
        return { count: 1 };
      },
    },
    stockMovement: { create: async () => ({}) },
  };

  await decrementOrderStock(transaction as never, 'order-1', { allowNegative: true });
  assert.deepEqual(balances, [-1]);
});

test('keeps unpaid cash checkout from creating negative inventory', async () => {
  const transaction = {
    orderItem: {
      findMany: async () => [
        { quantity: 2, product: { id: 'product-1', name: 'Creatina' }, kit: null },
      ],
    },
    product: {
      findFirst: async () => ({ id: 'product-1', stock: 1, controlsBatch: false }),
      updateMany: async () => ({ count: 0 }),
    },
  };

  await assert.rejects(
    decrementOrderStock(transaction as never, 'order-1'),
    /Estoque insuficiente para Creatina/,
  );
});

test('consumes valid batches by FEFO and records each lot used by the sale', async () => {
  const consumed: Array<{ id: string; quantity: number }> = [];
  const movements: Array<{ batchId?: string; quantity: number }> = [];
  const transaction = {
    orderItem: {
      findMany: async () => [
        { quantity: 3, product: { id: 'product-1', name: 'Creatina' }, kit: null },
      ],
    },
    product: {
      findFirst: async () => ({ id: 'product-1', stock: 5, controlsBatch: true }),
      updateMany: async () => ({ count: 1 }),
    },
    stockBatch: {
      findMany: async () => [
        { id: 'batch-first', currentQuantity: 2 },
        { id: 'batch-second', currentQuantity: 3 },
      ],
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { currentQuantity: { decrement: number } };
      }) => {
        consumed.push({ id: where.id, quantity: data.currentQuantity.decrement });
        return { count: 1 };
      },
    },
    stockMovement: {
      create: async ({ data }: { data: { batchId?: string; quantity: number } }) => {
        movements.push(data);
        return data;
      },
    },
  };

  await decrementOrderStock(transaction as never, 'order-1');

  assert.deepEqual(consumed, [
    { id: 'batch-first', quantity: 2 },
    { id: 'batch-second', quantity: 1 },
  ]);
  assert.deepEqual(
    movements.map(({ batchId, quantity }) => ({ batchId, quantity })),
    [
      { batchId: 'batch-first', quantity: 2 },
      { batchId: 'batch-second', quantity: 1 },
    ],
  );
});
