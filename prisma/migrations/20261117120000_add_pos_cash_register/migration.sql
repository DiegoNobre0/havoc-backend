-- CreateEnum
CREATE TYPE "OrderChannel" AS ENUM ('STOREFRONT', 'POS');
CREATE TYPE "CashSessionStatus" AS ENUM ('OPEN', 'CLOSED');
CREATE TYPE "PosPaymentMethod" AS ENUM ('CASH', 'PIX', 'DEBIT_CARD', 'CREDIT_CARD');
CREATE TYPE "CashMovementType" AS ENUM ('SUPPLY', 'WITHDRAWAL', 'CASH_SALE', 'REFUND', 'ADJUSTMENT');

-- AlterTable
ALTER TABLE "orders"
    ADD COLUMN "channel" "OrderChannel" NOT NULL DEFAULT 'STOREFRONT',
    ADD COLUMN "cashSessionId" TEXT,
    ADD COLUMN "posIdempotencyKey" TEXT;

-- CreateTable
CREATE TABLE "cash_sessions" (
    "id" TEXT NOT NULL,
    "status" "CashSessionStatus" NOT NULL DEFAULT 'OPEN',
    "openingBalance" DECIMAL(10,2) NOT NULL,
    "expectedBalance" DECIMAL(10,2),
    "countedBalance" DECIMAL(10,2),
    "difference" DECIMAL(10,2),
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "notes" TEXT,
    "openedById" TEXT NOT NULL,
    "closedById" TEXT,
    CONSTRAINT "cash_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_sessions_opening_balance_check" CHECK ("openingBalance" >= 0),
    CONSTRAINT "cash_sessions_counted_balance_check" CHECK ("countedBalance" IS NULL OR "countedBalance" >= 0)
);

CREATE TABLE "cash_movements" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "type" "CashMovementType" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "amountTendered" DECIMAL(10,2),
    "changeAmount" DECIMAL(10,2),
    "description" TEXT,
    "orderId" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_movements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_movements_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "cash_movements_tendered_check" CHECK ("amountTendered" IS NULL OR "amountTendered" >= "amount"),
    CONSTRAINT "cash_movements_change_check" CHECK ("changeAmount" IS NULL OR "changeAmount" >= 0)
);

CREATE TABLE "pos_payments" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "method" "PosPaymentMethod" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "amountTendered" DECIMAL(10,2),
    "changeAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "installments" INTEGER NOT NULL DEFAULT 1,
    "authorizationCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pos_payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "pos_payments_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "pos_payments_change_check" CHECK ("changeAmount" >= 0),
    CONSTRAINT "pos_payments_installments_check" CHECK ("installments" BETWEEN 1 AND 24),
    CONSTRAINT "pos_payments_tendered_check" CHECK ("amountTendered" IS NULL OR "amountTendered" >= "amount")
);

-- CreateIndex
CREATE UNIQUE INDEX "orders_posIdempotencyKey_key" ON "orders"("posIdempotencyKey");
CREATE INDEX "orders_cashSessionId_idx" ON "orders"("cashSessionId");
CREATE INDEX "orders_channel_idx" ON "orders"("channel");
CREATE INDEX "cash_sessions_status_openedAt_idx" ON "cash_sessions"("status", "openedAt");
CREATE INDEX "cash_sessions_openedById_idx" ON "cash_sessions"("openedById");
CREATE INDEX "cash_sessions_closedById_idx" ON "cash_sessions"("closedById");
CREATE UNIQUE INDEX "cash_sessions_one_open_idx" ON "cash_sessions"("status") WHERE "status" = 'OPEN';
CREATE INDEX "cash_movements_sessionId_createdAt_idx" ON "cash_movements"("sessionId", "createdAt");
CREATE INDEX "cash_movements_sessionId_type_idx" ON "cash_movements"("sessionId", "type");
CREATE INDEX "cash_movements_orderId_idx" ON "cash_movements"("orderId");
CREATE INDEX "cash_movements_userId_idx" ON "cash_movements"("userId");
CREATE UNIQUE INDEX "cash_movements_one_cash_sale_per_order_idx" ON "cash_movements"("orderId") WHERE "type" = 'CASH_SALE';
CREATE INDEX "pos_payments_orderId_idx" ON "pos_payments"("orderId");
CREATE INDEX "pos_payments_method_createdAt_idx" ON "pos_payments"("method", "createdAt");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cashSessionId_fkey" FOREIGN KEY ("cashSessionId") REFERENCES "cash_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cash_sessions" ADD CONSTRAINT "cash_sessions_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_sessions" ADD CONSTRAINT "cash_sessions_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "cash_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "pos_payments" ADD CONSTRAINT "pos_payments_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
