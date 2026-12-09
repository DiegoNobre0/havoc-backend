import './environment.js';
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
try {
  console.log(JSON.stringify({
    products: await prisma.product.findMany({
      where: { slug: { startsWith: 'qa-' } },
      select: { name: true, stock: true },
    }),
    sessions: await prisma.cashSession.findMany(),
    orders: await prisma.order.findMany({
      select: { code: true, status: true, total: true, posPayments: true },
    }),
  }, null, 2));
} finally {
  await prisma.$disconnect();
}
