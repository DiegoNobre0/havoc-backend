-- AlterTable
ALTER TABLE "orders"
ADD COLUMN "paymentFeeTotal" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "netTotal" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "pos_payments"
ADD COLUMN "feePercent" DECIMAL(6,4) NOT NULL DEFAULT 0,
ADD COLUMN "feeAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "netAmount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "payment_fee_rules" (
    "id" TEXT NOT NULL,
    "channel" "OrderChannel" NOT NULL DEFAULT 'POS',
    "method" "PosPaymentMethod" NOT NULL,
    "installments" INTEGER NOT NULL DEFAULT 1,
    "feePercent" DECIMAL(6,4) NOT NULL DEFAULT 0,
    "fixedFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "label" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_fee_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_fee_rules_channel_method_isActive_idx" ON "payment_fee_rules"("channel", "method", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "payment_fee_rules_channel_method_installments_key" ON "payment_fee_rules"("channel", "method", "installments");
