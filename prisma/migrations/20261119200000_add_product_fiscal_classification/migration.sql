-- CreateEnum
CREATE TYPE "FiscalClassificationStatus" AS ENUM ('PENDING', 'SUGGESTED', 'CONFIRMED', 'BLOCKED');
CREATE TYPE "FiscalTaxProfile" AS ENUM ('CSOSN_102', 'CSOSN_400', 'CSOSN_500');

-- AlterTable
ALTER TABLE "products"
    ADD COLUMN "fiscalStatus" "FiscalClassificationStatus" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN "fiscalProfile" "FiscalTaxProfile",
    ADD COLUMN "fiscalSource" TEXT,
    ADD COLUMN "fiscalConfidence" DECIMAL(5,4),
    ADD COLUMN "fiscalRuleVersion" TEXT,
    ADD COLUMN "fiscalBlockedReason" TEXT,
    ADD COLUMN "fiscalReviewedAt" TIMESTAMP(3),
    ADD COLUMN "fiscalReviewedById" TEXT;

ALTER TABLE "order_items"
    ADD COLUMN "fiscalStatus" "FiscalClassificationStatus",
    ADD COLUMN "fiscalProfile" "FiscalTaxProfile",
    ADD COLUMN "fiscalProductCode" TEXT,
    ADD COLUMN "fiscalDescription" TEXT,
    ADD COLUMN "fiscalGtin" TEXT,
    ADD COLUMN "fiscalNcm" TEXT,
    ADD COLUMN "fiscalCest" TEXT,
    ADD COLUMN "fiscalCfop" TEXT,
    ADD COLUMN "fiscalOrigin" INTEGER,
    ADD COLUMN "fiscalCsosn" TEXT,
    ADD COLUMN "fiscalPisCst" TEXT,
    ADD COLUMN "fiscalCofinsCst" TEXT,
    ADD COLUMN "fiscalTaxableUnit" TEXT;

-- Constraints and operational indexes
ALTER TABLE "products" ADD CONSTRAINT "products_fiscal_confidence_check"
    CHECK ("fiscalConfidence" IS NULL OR ("fiscalConfidence" >= 0 AND "fiscalConfidence" <= 1));
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_fiscal_origin_check"
    CHECK ("fiscalOrigin" IS NULL OR "fiscalOrigin" BETWEEN 0 AND 8);
CREATE INDEX "products_fiscalStatus_idx" ON "products"("fiscalStatus");
CREATE INDEX "products_fiscalProfile_idx" ON "products"("fiscalProfile");
