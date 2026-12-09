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
