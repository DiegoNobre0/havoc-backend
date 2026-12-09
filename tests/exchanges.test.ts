import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateExchangeSettlement } from '../src/modules/exchanges/exchanges.utils.js';

test('calculates even, customer pays, store credit and cash refund settlements', () => {
  assert.deepEqual(calculateExchangeSettlement(10000, 10000), {
    returnedCents: 10000,
    replacementCents: 10000,
    differenceCents: 0,
    settlementType: 'EVEN',
    customerPaysCents: 0,
    refundOrCreditCents: 0,
  });

  assert.deepEqual(calculateExchangeSettlement(10000, 15000), {
    returnedCents: 10000,
    replacementCents: 15000,
    differenceCents: 5000,
    settlementType: 'CUSTOMER_PAYS',
    customerPaysCents: 5000,
    refundOrCreditCents: 0,
  });

  assert.deepEqual(calculateExchangeSettlement(10000, 6000, 'STORE_CREDIT'), {
    returnedCents: 10000,
    replacementCents: 6000,
    differenceCents: -4000,
    settlementType: 'STORE_CREDIT',
    customerPaysCents: 0,
    refundOrCreditCents: 4000,
  });

  assert.deepEqual(calculateExchangeSettlement(10000, 0, 'CASH_REFUND'), {
    returnedCents: 10000,
    replacementCents: 0,
    differenceCents: -10000,
    settlementType: 'CASH_REFUND',
    customerPaysCents: 0,
    refundOrCreditCents: 10000,
  });
});
