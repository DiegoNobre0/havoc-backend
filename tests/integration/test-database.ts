import assert from 'node:assert/strict';
import { prisma } from '../../src/database/prisma.js';

export async function assertTestDatabase() {
  const [database] = await prisma.$queryRaw<
    Array<{ name: string }>
  >`SELECT current_database() AS name`;
  assert.ok(database?.name.endsWith('_test'), 'Os testes devem usar um banco terminado em _test.');
}

export async function cleanTestDatabase() {
  await assertTestDatabase();
  await prisma.$executeRawUnsafe(`
    DO $$
    DECLARE tables_to_clean TEXT;
    BEGIN
      SELECT string_agg(format('%I.%I', schemaname, tablename), ', ')
      INTO tables_to_clean
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations';

      IF tables_to_clean IS NOT NULL THEN
        EXECUTE 'TRUNCATE TABLE ' || tables_to_clean || ' RESTART IDENTITY CASCADE';
      END IF;
    END $$
  `);
}

export async function createTestUser() {
  return prisma.user.create({
    data: {
      name: 'Operador Integração',
      email: `integration-${crypto.randomUUID()}@havoc.test`,
      password: 'not-used-in-integration-tests',
      role: 'ADMIN',
    },
  });
}

export async function createTestProduct(input: {
  name: string;
  stock?: number;
  controlsBatch?: boolean;
  price?: number;
}) {
  return prisma.product.create({
    data: {
      name: input.name,
      slug: `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${crypto.randomUUID()}`,
      unit: 'UN',
      price: input.price ?? 10,
      stock: input.stock ?? 0,
      controlsBatch: input.controlsBatch ?? false,
    },
  });
}
