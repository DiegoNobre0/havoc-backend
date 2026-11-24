import assert from 'node:assert/strict';
import test from 'node:test';
import {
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
    discountCents: 500,
    totalCents: 8000,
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
