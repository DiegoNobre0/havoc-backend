import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { prisma } from '../../src/database/prisma.js';
import { StockService } from '../../src/modules/catalog/products/stock.service.js';
import { AppError } from '../../src/shared/errors/AppError.js';
import { redis } from '../../src/shared/redis/redis.js';
import {
  assertTestDatabase,
  cleanTestDatabase,
  createTestProduct,
  createTestUser,
} from './test-database.js';

const stockService = new StockService();
const futureDate = (days: number) => new Date(Date.now() + days * 86_400_000);

before(async () => {
  await assertTestDatabase();
  await redis.ping();
});

beforeEach(async () => {
  await cleanTestDatabase();
  await redis.flushdb();
});

after(async () => {
  await prisma.$disconnect();
  await redis.quit();
});

test('consome lotes por FEFO e reverte integralmente uma saida sem saldo valido', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto com lote', controlsBatch: true });

  await stockService.createMovement(
    product.id,
    { operation: 'IN', quantity: 2, batchCode: 'LOTE-LONGO', expirationDate: futureDate(60) },
    user.id,
  );
  await stockService.createMovement(
    product.id,
    { operation: 'IN', quantity: 2, batchCode: 'LOTE-CURTO', expirationDate: futureDate(15) },
    user.id,
  );

  const result = await stockService.createMovement(
    product.id,
    { operation: 'OUT', quantity: 3, reason: 'Teste FEFO' },
    user.id,
  );

  assert.equal(result.newStock, 1);
  const batches = await prisma.stockBatch.findMany({
    where: { productId: product.id },
    orderBy: { expirationDate: 'asc' },
  });
  assert.deepEqual(
    batches.map(({ code, currentQuantity }) => ({ code, currentQuantity })),
    [
      { code: 'LOTE-CURTO', currentQuantity: 0 },
      { code: 'LOTE-LONGO', currentQuantity: 1 },
    ],
  );

  const movementCount = await prisma.stockMovement.count({ where: { productId: product.id } });
  await assert.rejects(
    stockService.createMovement(product.id, { operation: 'OUT', quantity: 2 }, user.id),
    /Estoque válido insuficiente/,
  );

  const productAfterFailure = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
  const batchesAfterFailure = await prisma.stockBatch.findMany({
    where: { productId: product.id },
    orderBy: { expirationDate: 'asc' },
  });
  assert.equal(productAfterFailure.stock, 1);
  assert.deepEqual(
    batchesAfterFailure.map(({ currentQuantity }) => currentQuantity),
    [0, 1],
  );
  assert.equal(
    await prisma.stockMovement.count({ where: { productId: product.id } }),
    movementCount,
  );
});

test('rejeita entrada de lote vencido sem alterar produto ou ledger', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto vencido', controlsBatch: true });

  await assert.rejects(
    stockService.createMovement(
      product.id,
      {
        operation: 'IN',
        quantity: 5,
        batchCode: 'VENCIDO',
        expirationDate: new Date(Date.now() - 86_400_000),
      },
      user.id,
    ),
    /Não é permitido receber lote vencido/,
  );

  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 0);
  assert.equal(await prisma.stockBatch.count({ where: { productId: product.id } }), 0);
  assert.equal(await prisma.stockMovement.count({ where: { productId: product.id } }), 0);
});

test('duas saidas concorrentes nunca deixam estoque negativo ou duplicam a baixa', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto concorrente', stock: 1 });

  const results = await Promise.allSettled([
    stockService.createMovement(product.id, { operation: 'OUT', quantity: 1 }, user.id),
    stockService.createMovement(product.id, { operation: 'OUT', quantity: 1 }, user.id),
  ]);

  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
  const rejected = results.find(({ status }) => status === 'rejected') as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof AppError);
  assert.equal(rejected.reason.statusCode, 422);
  assert.match(rejected.reason.message, /Estoque insuficiente/);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 0);
  assert.equal(
    await prisma.stockMovement.count({ where: { productId: product.id, type: 'OUT' } }),
    1,
  );
});
