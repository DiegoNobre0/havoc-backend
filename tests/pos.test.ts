import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPaymentConference,
  calculateBreakdownTotalCents,
  calculateExpectedBalance,
  calculateSaleTotals,
  centsToDecimalString,
  toMoneyCents,
  validateAndTotalPayments,
} from '../src/modules/pos/pos.utils.js';
import {
  buildCashClosingPrintPayload,
  buildCashOpeningPrintPayload,
} from '../src/modules/pos/cash-session-print.utils.js';

test('converts money and formats cents without floating point arithmetic', () => {
  assert.equal(toMoneyCents(10.25), 1025);
  assert.equal(toMoneyCents('0.01'), 1);
  assert.equal(centsToDecimalString(1025), '10.25');
  assert.equal(centsToDecimalString(-5), '-0.05');
});

test('totals split payments exactly', () => {
  const payments = validateAndTotalPayments(
    [
      { method: 'PIX', amount: 40 },
      { method: 'CREDIT_CARD', amount: 60, installments: 3 },
    ],
    10000,
  );
  assert.equal(
    payments.reduce((total, payment) => total + payment.amountCents, 0),
    10000,
  );
  assert.equal(payments[1]?.installments, 3);
});

test('calculates subtotal, discount and final sale total', () => {
  assert.deepEqual(calculateSaleTotals([2500, 4990, 1010], 500), {
    subtotalCents: 8500,
    shippingCents: 0,
    discountCents: 500,
    totalCents: 8000,
  });
  assert.deepEqual(calculateSaleTotals([2500, 4990], 500, 1000), {
    subtotalCents: 7490,
    shippingCents: 1000,
    discountCents: 500,
    totalCents: 7990,
  });
  assert.throws(() => calculateSaleTotals([1000], 1001), /maior que o subtotal/);
});

test('calculates cash change from tendered amount', () => {
  const [payment] = validateAndTotalPayments(
    [{ method: 'CASH', amount: 75.5, amountTendered: 100 }],
    7550,
  );
  assert.equal(payment?.changeCents, 2450);
});

test('rejects payment mismatch and invalid cash tender', () => {
  assert.throws(
    () => validateAndTotalPayments([{ method: 'PIX', amount: 9.99 }], 1000),
    /exatamente igual/,
  );
  assert.throws(
    () => validateAndTotalPayments([{ method: 'CASH', amount: 10, amountTendered: 9 }], 1000),
    /não pode ser menor/,
  );
});

test('calculates expected cash balance by movement type', () => {
  assert.equal(
    calculateExpectedBalance(10000, [
      { type: 'SUPPLY', amountCents: 2000 },
      { type: 'CASH_SALE', amountCents: 5000 },
      { type: 'WITHDRAWAL', amountCents: 1000 },
      { type: 'REFUND', amountCents: 500 },
      { type: 'ADJUSTMENT', amountCents: 250 },
    ]),
    15750,
  );
});

test('calculates Brazilian bills and coins breakdown accurately', () => {
  const total = calculateBreakdownTotalCents({
    '200': 1,
    '50': 2,
    '10': 1,
    '1': 3,
    '0.50': 2,
    '0.25': 1,
  });
  // 200 + 100 + 10 + 3 + 1 + 0.25 = 314.25
  assert.equal(total, 31425);
});

test('builds payment conference and flags discrepancies across payment methods', () => {
  const ok = buildPaymentConference({
    expectedCashCents: 15000,
    countedCashCents: 15000,
    expectedPixCents: 8000,
    countedPixCents: 8000,
    expectedDebitCents: 5000,
    countedDebitCents: 5000,
    expectedCreditCents: 10000,
    countedCreditCents: 10000,
    blindClose: true,
  });
  assert.equal(ok.hasDiscrepancy, false);
  assert.equal(ok.totalExpected, 380);
  assert.equal(ok.totalDifference, 0);
  assert.equal(ok.blindClose, true);

  const missingCash = buildPaymentConference({
    expectedCashCents: 15000,
    countedCashCents: 13000,
    expectedPixCents: 8000,
    countedPixCents: 8000,
    expectedDebitCents: 5000,
    countedDebitCents: 5000,
    expectedCreditCents: 10000,
    countedCreditCents: 10000,
    blindClose: false,
  });
  assert.equal(missingCash.hasDiscrepancy, true);
  assert.equal(missingCash.cash.difference, -20);
  assert.equal(missingCash.totalDifference, -20);
});

test('builds complete opening and closing cash print payloads', () => {
  const opening = buildCashOpeningPrintPayload({
    id: 'a1b2c3d4-0000-0000-0000-000000000000',
    openedAt: '2026-12-10T12:00:00Z',
    openingBalance: 150,
    notes: 'Fundo de troco inicial',
    openedBy: { name: 'Havoc Atendente' },
  });
  assert.equal(opening.tipo, 'ABERTURA_CAIXA');
  assert.equal(opening.codigoSessao, 'A1B2C3D4');
  assert.equal(opening.saldoInicial, 150);
  assert.equal(opening.operador, 'Havoc Atendente');

  const closing = buildCashClosingPrintPayload({
    session: {
      id: 'a1b2c3d4-0000-0000-0000-000000000000',
      openedAt: '2026-12-10T12:00:00Z',
      closedAt: '2026-12-10T21:00:00Z',
      openingBalance: 150,
      expectedBalance: 300,
      countedBalance: 295,
      difference: -5,
      countedBreakdown: { '100': 2, '50': 1, '20': 2, '5': 1 },
      paymentConference: {
        cash: { expected: 300, counted: 295, difference: -5 },
        pix: { expected: 120, counted: 120, difference: 0 },
        debit: { expected: 80, counted: 80, difference: 0 },
        credit: { expected: 200, counted: 200, difference: 0 },
        totalExpected: 700,
        totalCounted: 695,
        totalDifference: -5,
        hasDiscrepancy: true,
        blindClose: false,
      },
      notes: 'Faltou R$ 5 no troco',
      openedBy: { name: 'Havoc Atendente' },
      closedBy: { name: 'Havoc Administrador' },
    },
    orders: [
      {
        status: 'CONFIRMED',
        subtotal: 590,
        shippingCost: 15,
        discount: 5,
        total: 600,
        paymentFeeTotal: 10,
        netTotal: 590,
        itemsCount: 4,
        posPayments: [
          { method: 'CASH', amount: 200 },
          { method: 'PIX', amount: 120 },
          { method: 'DEBIT_CARD', amount: 80 },
          { method: 'CREDIT_CARD', amount: 200 },
        ],
      },
      {
        status: 'CANCELLED',
        subtotal: 50,
        shippingCost: 0,
        discount: 0,
        total: 50,
        paymentFeeTotal: 0,
        netTotal: 50,
        itemsCount: 1,
        posPayments: [{ method: 'PIX', amount: 50 }],
      },
    ],
    movements: [
      {
        type: 'SUPPLY',
        amount: 50,
        description: 'Troco adicional',
        createdAt: '2026-12-10T14:00:00Z',
        userName: 'Havoc Administrador',
      },
      {
        type: 'WITHDRAWAL',
        amount: 100,
        description: 'Pagamento motoboy',
        createdAt: '2026-12-10T16:00:00Z',
        userName: 'Havoc Atendente',
      },
      {
        type: 'CASH_SALE',
        amount: 200,
        amountTendered: 220,
        changeAmount: 20,
        createdAt: '2026-12-10T15:00:00Z',
        userName: 'Havoc Atendente',
      },
    ],
    hideExpected: false,
  });

  assert.equal(closing.tipo, 'FECHAMENTO_CAIXA');
  assert.equal(closing.resumoVendas.quantidadeVendas, 1);
  assert.equal(closing.resumoVendas.vendasCanceladas, 1);
  assert.equal(closing.resumoVendas.trocoTotalDinheiro, 20);
  assert.equal(closing.movimentacoes.suprimentosTotal, 50);
  assert.equal(closing.movimentacoes.sangriasTotal, 100);
  assert.equal(closing.conferencia.totalDiferenca, -5);
  assert.equal(closing.cedulas.length, 4);

  const blindClosing = buildCashClosingPrintPayload({
    session: {
      id: 'a1b2c3d4-0000-0000-0000-000000000000',
      openedAt: '2026-12-10T12:00:00Z',
      closedAt: '2026-12-10T21:00:00Z',
      openingBalance: 150,
      expectedBalance: 300,
      countedBalance: 295,
      difference: -5,
      openedBy: { name: 'Havoc Atendente' },
    },
    orders: [],
    movements: [],
    hideExpected: true,
  });
  assert.equal(blindClosing.blindClose, true);
  assert.equal(blindClosing.conferencia.dinheiro.esperado, null);
  assert.equal(blindClosing.conferencia.dinheiro.diferenca, null);
  assert.equal(blindClosing.conferencia.dinheiro.contado, 295);
});
