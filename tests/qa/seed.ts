import './environment.js';
import { PrismaClient } from '@prisma/client';
import { hash } from 'bcryptjs';

const prisma = new PrismaClient();
try {
  const password = await hash('HavocQA123!', 10);
  for (const role of ['ADMIN', 'OPERADOR', 'VISUALIZADOR'] as const) {
    const email = `${role.toLowerCase()}@qa.havoc.test`;
    await prisma.user.upsert({
      where: { email },
      create: { name: `QA ${role}`, email, password, role },
      update: { password, isActive: true, deletedAt: null },
    });
  }
  const category = await prisma.category.upsert({
    where: { slug: 'qa-suplementos' },
    create: { name: 'QA Suplementos', slug: 'qa-suplementos' },
    update: {},
  });
  const fixtures = [
    { name: 'QA Creatina 300g', slug: 'qa-creatina', sku: 'QA-CRE', price: 89.9, stock: 20 },
    { name: 'QA Whey Chocolate 900g', slug: 'qa-whey', sku: 'QA-WHEY', price: 149.9, stock: 10 },
    { name: 'QA Última Unidade', slug: 'qa-ultima', sku: 'QA-ULT', price: 10, stock: 1 },
    { name: 'QA Sem Estoque', slug: 'qa-sem-estoque', sku: 'QA-ZERO', price: 25, stock: 0 },
  ];
  const products = [];
  for (const fixture of fixtures) {
    products.push(await prisma.product.upsert({
      where: { slug: fixture.slug },
      create: {
        ...fixture, description: 'Produto fictício para testes de qualidade.',
        brand: 'Havoc QA', unit: 'UN', imageUrl: 'http://localhost:4201/qa/produto.svg',
        categories: { connect: { id: category.id } },
      },
      update: { imageUrl: 'http://localhost:4201/qa/produto.svg' },
    }));
  }
  await prisma.productBarcode.upsert({
    where: { code: '7891234567895' },
    create: { productId: products[0]!.id, code: '7891234567895', type: 'EAN13', isPrimary: true },
    update: {},
  });
  await prisma.kit.upsert({
    where: { slug: 'qa-kit-treino' },
    create: {
      name: 'QA Kit Treino', slug: 'qa-kit-treino', finalPrice: 219.9,
      imageUrl: 'http://localhost:4201/qa/produto.svg',
      discountType: 'FIXED', discountValue: 19.9,
      items: { create: products.slice(0, 2).map((product) => ({ productId: product.id, quantity: 1 })) },
    },
    update: { imageUrl: 'http://localhost:4201/qa/produto.svg' },
  });
  console.log('QA: 3 usuários, 4 produtos e 1 kit preparados. Senha local: HavocQA123!');
} finally {
  await prisma.$disconnect();
}
