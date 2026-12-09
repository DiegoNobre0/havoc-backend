import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatePaymentFee } from '../src/modules/payment-fees/payment-fees.utils.js';
import { resolveRuleForPayment } from '../src/modules/payment-fees/payment-fees.service.js';

test('calculates percentage and fixed payment fees accurately', () => {
  assert.deepEqual(calculatePaymentFee(10_000, null), {
    feePercent: 0,
    feeCents: 0,
    netCents: 10_000,
  });

  // PIX 0.99% on R$ 100,00 -> R$ 0,99 fee, R$ 99,01 net
  assert.deepEqual(calculatePaymentFee(10_000, { feePercent: 0.99, fixedFee: 0 }), {
    feePercent: 0.99,
    feeCents: 99,
    netCents: 9_901,
  });

  // Crédito 3.49% + R$ 0,40 fixed on R$ 100,00 -> R$ 3,89 fee, R$ 96,11 net
  assert.deepEqual(calculatePaymentFee(10_000, { feePercent: 3.49, fixedFee: 0.4 }), {
    feePercent: 3.49,
    feeCents: 389,
    netCents: 9_611,
  });
});

test('resolves exact installment rule or falls back to 1x rule', () => {
  const rules = [
    { channel: 'POS' as const, method: 'CREDIT_CARD' as const, installments: 1, feePercent: 2.99, fixedFee: 0, isActive: true },
    { channel: 'POS' as const, method: 'CREDIT_CARD' as const, installments: 6, feePercent: 6.49, fixedFee: 0, isActive: true },
    { channel: 'POS' as const, method: 'PIX' as const, installments: 1, feePercent: 0.99, fixedFee: 0, isActive: true },
  ];

  assert.equal(resolveRuleForPayment(rules, 'POS', 'CREDIT_CARD', 6)?.feePercent, 6.49);
  assert.equal(resolveRuleForPayment(rules, 'POS', 'CREDIT_CARD', 3)?.feePercent, 2.99);
  assert.equal(resolveRuleForPayment(rules, 'POS', 'PIX', 1)?.feePercent, 0.99);
  assert.equal(resolveRuleForPayment(rules, 'POS', 'DEBIT_CARD', 1), null);
});
