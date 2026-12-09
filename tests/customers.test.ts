import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canSaveStorefrontCustomer,
  normalizeCpf,
  normalizeDigits,
  normalizePhone,
} from '../src/modules/customers/customers.utils.js';

void test('normalizeDigits strips non-numeric characters and returns null for empty input', () => {
  assert.equal(normalizeDigits('(71) 99988-7766'), '71999887766');
  assert.equal(normalizeDigits('123.456.789-01'), '12345678901');
  assert.equal(normalizeDigits('abc'), null);
  assert.equal(normalizeDigits(null), null);
});

void test('normalizePhone validates Brazilian phone digit lengths (10-13 digits)', () => {
  assert.equal(normalizePhone('(71) 99988-7766'), '71999887766');
  assert.equal(normalizePhone('(71) 3621-1000'), '7136211000');
  assert.equal(normalizePhone('12345'), null);
});

void test('normalizeCpf validates exact 11-digit CPF values', () => {
  assert.equal(normalizeCpf('123.456.789-01'), '12345678901');
  assert.equal(normalizeCpf('123.456.789'), null);
  assert.equal(normalizeCpf('123456789012'), null);
});

void test('canSaveStorefrontCustomer requires both valid phone and CPF', () => {
  assert.equal(
    canSaveStorefrontCustomer({ phone: '(71) 99988-7766', cpf: '123.456.789-01' }),
    true,
  );
  assert.equal(
    canSaveStorefrontCustomer({ phone: '(71) 99988-7766', cpf: '123' }),
    false,
  );
  assert.equal(
    canSaveStorefrontCustomer({ phone: '999', cpf: '123.456.789-01' }),
    false,
  );
});
