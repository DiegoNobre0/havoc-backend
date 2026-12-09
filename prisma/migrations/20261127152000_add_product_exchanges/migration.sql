-- CreateEnum
CREATE TYPE "ExchangeItemCondition" AS ENUM ('RESALE', 'DAMAGED');

-- CreateEnum
CREATE TYPE "ExchangeSettlementType" AS ENUM ('EVEN', 'CUSTOMER_PAYS', 'STORE_CREDIT', 'CASH_REFUND');

-- CreateTable
CREATE TABLE "product_exchanges" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "customerId" TEXT,
    "userId" TEXT NOT NULL,
    "cashSessionId" TEXT,
    "reason" TEXT NOT NULL,
    "returnedTotal" DECIMAL(10,2) NOT NULL,
    "replacementTotal" DECIMAL(10,2) NOT NULL,
    "difference" DECIMAL(10,2) NOT NULL,
    "settlementType" "ExchangeSettlementType" NOT NULL,
    "paymentMethod" "PosPaymentMethod",
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_exchanges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_exchange_returned_items" (
    "id" TEXT NOT NULL,
    "exchangeId" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "totalPrice" DECIMAL(10,2) NOT NULL,
    "condition" "ExchangeItemCondition" NOT NULL,

    CONSTRAINT "product_exchange_returned_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_exchange_replacement_items" (
    "id" TEXT NOT NULL,
    "exchangeId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "totalPrice" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "product_exchange_replacement_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_exchanges_code_key" ON "product_exchanges"("code");

-- CreateIndex
CREATE INDEX "product_exchanges_orderId_idx" ON "product_exchanges"("orderId");

-- CreateIndex
CREATE INDEX "product_exchanges_customerId_idx" ON "product_exchanges"("customerId");

-- CreateIndex
CREATE INDEX "product_exchanges_createdAt_idx" ON "product_exchanges"("createdAt");

-- CreateIndex
CREATE INDEX "product_exchange_returned_items_exchangeId_idx" ON "product_exchange_returned_items"("exchangeId");

-- CreateIndex
CREATE INDEX "product_exchange_returned_items_orderItemId_idx" ON "product_exchange_returned_items"("orderItemId");

-- CreateIndex
CREATE INDEX "product_exchange_replacement_items_exchangeId_idx" ON "product_exchange_replacement_items"("exchangeId");

-- AddForeignKey
ALTER TABLE "product_exchanges" ADD CONSTRAINT "product_exchanges_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchanges" ADD CONSTRAINT "product_exchanges_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchanges" ADD CONSTRAINT "product_exchanges_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchanges" ADD CONSTRAINT "product_exchanges_cashSessionId_fkey" FOREIGN KEY ("cashSessionId") REFERENCES "cash_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchange_returned_items" ADD CONSTRAINT "product_exchange_returned_items_exchangeId_fkey" FOREIGN KEY ("exchangeId") REFERENCES "product_exchanges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchange_returned_items" ADD CONSTRAINT "product_exchange_returned_items_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchange_returned_items" ADD CONSTRAINT "product_exchange_returned_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchange_replacement_items" ADD CONSTRAINT "product_exchange_replacement_items_exchangeId_fkey" FOREIGN KEY ("exchangeId") REFERENCES "product_exchanges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_exchange_replacement_items" ADD CONSTRAINT "product_exchange_replacement_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
