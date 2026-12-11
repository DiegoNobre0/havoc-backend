import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateSoldProducts,
  allocateProportionally,
  extractOrderPayments,
  type SoldItemReportRow,
} from '../src/modules/orders/sales-report.utils.js';

test('allocateProportionally distributes order discount without losing cents', () => {
  const result = allocateProportionally(10, [100, 100, 100]);
  assert.deepEqual(result, [3.34, 3.33, 3.33]);
  assert.equal(
    Number(result.reduce((a, b) => a + b, 0).toFixed(2)),
    10,
  );
});

test('extractOrderPayments normalizes POS split payments and storefront payments', () => {
  const pos = extractOrderPayments({
    channel: 'POS',
    total: 250,
    posPayments: [
      { method: 'PIX', amount: 100 },
      { method: 'CREDIT_CARD', amount: 150, installments: 3 },
    ],
  });
  assert.deepEqual(pos, [
    { method: 'PIX', amount: 100, label: 'Pix' },
    { method: 'CREDIT_CARD', amount: 150, label: 'Crédito 3x' },
  ]);

  const storefront = extractOrderPayments({
    channel: 'STOREFRONT',
    total: 180,
    payment: { method: 'PAYMENT_LINK', amount: 180 },
  });
  assert.deepEqual(storefront, [
    { method: 'CREDIT_CARD', amount: 180, label: 'Link Pagamento' },
  ]);
});

test('aggregateSoldProducts consolidates units, distinct orders, profit and margin', () => {
  const rows: SoldItemReportRow[] = [
    {
      id: '1',
      orderId: 'ord-1',
      orderCode: 'HAV-1',
      soldAt: '2026-12-10T12:00:00Z',
      channel: 'POS',
      deliveryMethod: 'PICKUP',
      orderStatus: 'CONFIRMED',
      customerName: 'João',
      customerPhone: '71999999999',
      customerCpf: null,
      sellerId: 'u1',
      sellerName: 'Havoc Atendente',
      type: 'product',
      itemId: 'p1',
      itemName: '100 WHEY 900G MAX TITANIUM',
      brand: 'Max Titanium',
      sku: '10',
      barcode: '7899941200010',
      category: 'Whey Protein',
      currentStock: 8,
      quantity: 2,
      unitPrice: 150,
      grossTotal: 300,
      discountAllocated: 20,
      netRevenue: 280,
      unitCost: 90,
      totalCost: 180,
      profit: 100,
      marginPercent: 35.71,
      paymentSummary: 'Pix',
      paymentMethods: ['PIX'],
      fiscalStatus: 'AUTHORIZED',
      fiscalNumber: '12',
      fiscalSeries: '1',
    },
    {
      id: '2',
      orderId: 'ord-2',
      orderCode: 'HAV-2',
      soldAt: '2026-12-10T14:00:00Z',
      channel: 'STOREFRONT',
      deliveryMethod: 'DELIVERY',
      orderStatus: 'DELIVERED',
      customerName: 'Maria',
      customerPhone: '71988888888',
      customerCpf: '12345678900',
      sellerId: null,
      sellerName: 'Loja Online',
      type: 'product',
      itemId: 'p1',
      itemName: '100 WHEY 900G MAX TITANIUM',
      brand: 'Max Titanium',
      sku: '10',
      barcode: '7899941200010',
      category: 'Whey Protein',
      currentStock: 8,
      quantity: 1,
      unitPrice: 150,
      grossTotal: 150,
      discountAllocated: 0,
      netRevenue: 150,
      unitCost: 90,
      totalCost: 90,
      profit: 60,
      marginPercent: 40,
      paymentSummary: 'Crédito',
      paymentMethods: ['CREDIT_CARD'],
      fiscalStatus: null,
      fiscalNumber: null,
      fiscalSeries: null,
    },
  ];

  const aggregated = aggregateSoldProducts(rows);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0]?.unitsSold, 3);
  assert.equal(aggregated[0]?.ordersCount, 2);
  assert.equal(aggregated[0]?.grossRevenue, 450);
  assert.equal(aggregated[0]?.discountAllocated, 20);
  assert.equal(aggregated[0]?.netRevenue, 430);
  assert.equal(aggregated[0]?.totalCost, 270);
  assert.equal(aggregated[0]?.profit, 160);
  assert.equal(aggregated[0]?.marginPercent, 37.21);
});
