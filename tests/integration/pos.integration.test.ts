import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { prisma } from '../../src/database/prisma.js';
import { StockService } from '../../src/modules/catalog/products/stock.service.js';
import { FiscalService } from '../../src/modules/fiscal/fiscal.service.js';
import { PosService } from '../../src/modules/pos/pos.service.js';
import type { CreateSaleBody } from '../../src/modules/pos/pos.schemas.js';
import { AppError } from '../../src/shared/errors/AppError.js';
import { redis } from '../../src/shared/redis/redis.js';
import {
  assertTestDatabase,
  cleanTestDatabase,
  createTestProduct,
  createTestUser,
} from './test-database.js';

const posService = new PosService();
const stockService = new StockService();
const fiscalService = new FiscalService();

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

function saleFor(productId: string, quantity = 2): CreateSaleBody {
  return {
    customer: { name: 'Cliente Integração', cpf: '12345678909' },
    items: [{ type: 'product', id: productId, quantity }],
    payments: [
      { method: 'CASH', amount: 10, amountTendered: 15 },
      { method: 'PIX', amount: 10, authorizationCode: 'PIX-TESTE' },
    ],
  };
}

test('registra pagamento misto, troco, baixa unica e fechamento do caixa', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({
    name: 'Produto PDV',
    controlsBatch: true,
    price: 10,
  });
  await stockService.createMovement(
    product.id,
    {
      operation: 'IN',
      quantity: 4,
      batchCode: 'PDV-LONGO',
      expirationDate: new Date(Date.now() + 60 * 86_400_000),
    },
    user.id,
  );
  await prisma.product.update({
    where: { id: product.id },
    data: {
      ncm: '21069030',
      cfop: '5102',
      origin: 0,
      csosn: '102',
      pisCst: '49',
      cofinsCst: '49',
      taxableUnit: 'UN',
      fiscalStatus: 'CONFIRMED',
      fiscalProfile: 'CSOSN_102',
    },
  });
  await stockService.createMovement(
    product.id,
    {
      operation: 'IN',
      quantity: 1,
      batchCode: 'PDV-CURTO',
      expirationDate: new Date(Date.now() + 15 * 86_400_000),
    },
    user.id,
  );
  const session = await posService.openSession({ openingBalance: 100 }, user.id);

  await posService.addSupply(session.id, { amount: 20, description: 'Reforço de caixa' }, user.id);
  await posService.addWithdrawal(
    session.id,
    { amount: 5, description: 'Pequena despesa' },
    user.id,
  );

  const input = saleFor(product.id);
  const first = await posService.createSale(input, 'sale-mixed-1', user.id);
  const repeated = await posService.createSale(input, 'sale-mixed-1', user.id);
  await prisma.product.update({
    where: { id: product.id },
    data: { ncm: '99999999', fiscalStatus: 'PENDING', fiscalProfile: null },
  });

  assert.equal(repeated.order.id, first.order.id);
  assert.equal(first.order.total, 20);
  assert.equal(first.order.posPayments.length, 2);
  assert.equal(first.order.posPayments.find(({ method }) => method === 'CASH')?.changeAmount, 5);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 3);
  assert.equal(await prisma.order.count(), 1);
  assert.equal(await prisma.stockMovement.count({ where: { type: 'OUT' } }), 2);
  assert.equal(await prisma.cashMovement.count({ where: { type: 'CASH_SALE' } }), 1);
  const itemSnapshot = await prisma.orderItem.findFirstOrThrow({
    where: { orderId: first.order.id },
  });
  assert.equal(itemSnapshot.fiscalStatus, 'CONFIRMED');
  assert.equal(itemSnapshot.fiscalProfile, 'CSOSN_102');
  assert.equal(itemSnapshot.fiscalNcm, '21069030');
  assert.equal(itemSnapshot.fiscalCsosn, '102');
  const batches = await prisma.stockBatch.findMany({
    where: { productId: product.id },
    orderBy: { expirationDate: 'asc' },
  });
  assert.deepEqual(
    batches.map(({ code, currentQuantity }) => ({ code, currentQuantity })),
    [
      { code: 'PDV-CURTO', currentQuantity: 0 },
      { code: 'PDV-LONGO', currentQuantity: 3 },
    ],
  );

  const closed = await posService.closeSession(
    session.id,
    { countedBalance: 124, notes: 'Fechamento de integração' },
    user.id,
  );
  assert.equal(closed.expectedBalance, 125);
  assert.equal(closed.countedBalance, 124);
  assert.equal(closed.difference, -1);
});

test('rejeita reutilizacao da chave idempotente com venda diferente', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto idempotente', stock: 5, price: 10 });
  await posService.openSession({ openingBalance: 0 }, user.id);
  await posService.createSale(saleFor(product.id), 'same-key', user.id);

  await assert.rejects(
    posService.createSale(saleFor(product.id, 1), 'same-key', user.id),
    /chave de idempotência já foi usada/,
  );
  assert.equal(await prisma.order.count(), 1);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 3);
});

test('falta de estoque reverte pedido, pagamentos, movimento de caixa e ledger', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto sem saldo', stock: 1, price: 10 });
  await posService.openSession({ openingBalance: 50 }, user.id);

  await assert.rejects(
    posService.createSale(saleFor(product.id), 'insufficient-stock', user.id),
    /Estoque insuficiente/,
  );

  assert.equal(await prisma.order.count(), 0);
  assert.equal(await prisma.posPayment.count(), 0);
  assert.equal(await prisma.cashMovement.count(), 0);
  assert.equal(await prisma.stockMovement.count(), 0);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 1);
});

test('requisicoes concorrentes com a mesma chave criam uma unica venda', async () => {
  const user = await createTestUser();
  const product = await createTestProduct({ name: 'Produto simultaneo', stock: 5, price: 10 });
  await posService.openSession({ openingBalance: 0 }, user.id);
  const input = saleFor(product.id);

  const sales = await Promise.all([
    posService.createSale(input, 'concurrent-key', user.id),
    posService.createSale(input, 'concurrent-key', user.id),
  ]);

  assert.equal(sales[0].order.id, sales[1].order.id);
  assert.equal(await prisma.order.count(), 1);
  assert.equal(await prisma.posPayment.count(), 2);
  assert.equal(await prisma.stockMovement.count({ where: { type: 'OUT' } }), 1);
  assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stock, 3);
});

test('abertura concorrente permite apenas um caixa aberto', async () => {
  const user = await createTestUser();
  const results = await Promise.allSettled([
    posService.openSession({ openingBalance: 10 }, user.id),
    posService.openSession({ openingBalance: 20 }, user.id),
  ]);

  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
  assert.equal(await prisma.cashSession.count({ where: { status: 'OPEN' } }), 1);
});

test('standby fiscal bloqueia emissao, reemissao e cancelamento antes de acessar a SEFAZ', async () => {
  for (const operation of [
    () => fiscalService.issue(crypto.randomUUID(), crypto.randomUUID()),
    () => fiscalService.retry(crypto.randomUUID(), crypto.randomUUID(), 'retry-disabled'),
    () =>
      fiscalService.cancel(
        crypto.randomUUID(),
        'Justificativa fiscal de teste',
        crypto.randomUUID(),
      ),
  ]) {
    await assert.rejects(operation(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.statusCode, 503);
      assert.match(error.message, /emissão fiscal está desabilitada/i);
      return true;
    });
  }
  assert.equal(await prisma.fiscalDocument.count(), 0);
});
