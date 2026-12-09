import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loginBodySchema } from '../src/modules/auth/auth.schemas.js';
import { createUserBodySchema, updateUserBodySchema } from '../src/modules/users/users.schemas.js';

test('loginBodySchema accepts uppercase/whitespace usernames and normalizes to lowercase', () => {
  const parsedAdm = loginBodySchema.parse({
    email: '  HAVOC.ADM  ',
    password: 'StrongPassword1',
  });
  assert.equal(parsedAdm.email, 'havoc.adm');

  const parsedAtendente = loginBodySchema.parse({
    email: 'HAVOC.ATENDENTE',
    password: 'StrongPassword2',
  });
  assert.equal(parsedAtendente.email, 'havoc.atendente');
});

test('loginBodySchema rejects spaces inside login or short identifiers', () => {
  assert.throws(() => loginBodySchema.parse({ email: 'havoc adm', password: '123' }));
  assert.throws(() => loginBodySchema.parse({ email: 'ab', password: '123' }));
});

test('createUserBodySchema and updateUserBodySchema support username logins', () => {
  const created = createUserBodySchema.parse({
    name: 'Atendente Balcao',
    email: 'HAVOC.ATENDENTE',
    password: 'Password@456',
    role: 'OPERADOR',
  });
  assert.equal(created.email, 'havoc.atendente');
  assert.equal(created.role, 'OPERADOR');

  const updated = updateUserBodySchema.parse({
    email: 'HAVOC.ADM',
  });
  assert.equal(updated.email, 'havoc.adm');
});
