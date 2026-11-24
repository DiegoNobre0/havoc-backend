import assert from 'node:assert/strict';
import test from 'node:test';
import {
  gtinType,
  isUsableExpirationDate,
  isValidGtin,
  normalizeOptionalCode,
  stockOperationQuantityIsValid,
} from '../src/modules/catalog/products/stock.utils.js';

test('validates supported GTIN formats and check digits', () => {
  assert.equal(isValidGtin('96385074'), true);
  assert.equal(gtinType('96385074'), 'EAN-8');
  assert.equal(isValidGtin('036000291452'), true);
  assert.equal(gtinType('036000291452'), 'UPC-A');
  assert.equal(isValidGtin('4006381333931'), true);
  assert.equal(gtinType('4006381333931'), 'EAN-13');
  assert.equal(isValidGtin('10012345678902'), true);
  assert.equal(gtinType('10012345678902'), 'GTIN-14');
});

test('rejects unsupported, non-numeric and invalid checksum codes', () => {
  assert.equal(isValidGtin('4006381333932'), false);
  assert.equal(isValidGtin('ABC6381333931'), false);
  assert.equal(isValidGtin('123456789'), false);
});

test('normalizes empty optional codes', () => {
  assert.equal(normalizeOptionalCode('  SKU-10  '), 'SKU-10');
  assert.equal(normalizeOptionalCode('   '), undefined);
});

test('accepts only future expiration dates', () => {
  const now = new Date('2026-11-17T12:00:00.000Z');
  assert.equal(isUsableExpirationDate(new Date('2026-11-18T00:00:00.000Z'), now), true);
  assert.equal(isUsableExpirationDate(new Date('2026-11-17T12:00:00.000Z'), now), false);
  assert.equal(isUsableExpirationDate(new Date('2026-11-16T00:00:00.000Z'), now), false);
});

test('enforces stock operation quantity rules', () => {
  assert.equal(stockOperationQuantityIsValid('IN', 1), true);
  assert.equal(stockOperationQuantityIsValid('OUT', 0), false);
  assert.equal(stockOperationQuantityIsValid('ADJUST', 0), true);
  assert.equal(stockOperationQuantityIsValid('ADJUST', -1), false);
});
