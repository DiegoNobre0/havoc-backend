-- CreateEnum
CREATE TYPE "FiscalEvidenceSource" AS ENUM ('GTIN', 'DFE_XML', 'MANUAL');
CREATE TYPE "FiscalRuleStatus" AS ENUM ('DRAFT', 'APPROVED', 'DISABLED');

-- CreateTable
CREATE TABLE "product_fiscal_evidence" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "source" "FiscalEvidenceSource" NOT NULL,
    "sourceReference" TEXT NOT NULL,
    "gtin" TEXT,
    "ncm" TEXT,
    "cest" TEXT,
    "inboundTaxCode" TEXT,
    "issuerDocument" TEXT,
    "issuedAt" TIMESTAMP(3),
    "payloadHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "product_fiscal_evidence_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "fiscal_tax_rules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "FiscalRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "ncm" TEXT NOT NULL,
    "cest" TEXT,
    "inboundTaxCode" TEXT,
    "profile" "FiscalTaxProfile" NOT NULL,
    "outputCfop" TEXT NOT NULL,
    "outputOrigin" INTEGER NOT NULL,
    "outputPisCst" TEXT NOT NULL,
    "outputCofinsCst" TEXT NOT NULL,
    "outputTaxableUnit" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "approvedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_tax_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "product_fiscal_evidence_source_sourceReference_productId_key"
    ON "product_fiscal_evidence"("source", "sourceReference", "productId");
CREATE INDEX "product_fiscal_evidence_productId_createdAt_idx"
    ON "product_fiscal_evidence"("productId", "createdAt");
CREATE INDEX "product_fiscal_evidence_ncm_cest_idx"
    ON "product_fiscal_evidence"("ncm", "cest");
CREATE INDEX "fiscal_tax_rules_status_ncm_cest_idx"
    ON "fiscal_tax_rules"("status", "ncm", "cest");

-- Constraints
ALTER TABLE "product_fiscal_evidence" ADD CONSTRAINT "product_fiscal_evidence_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "fiscal_tax_rules" ADD CONSTRAINT "fiscal_tax_rules_origin_check"
    CHECK ("outputOrigin" BETWEEN 0 AND 8);
ALTER TABLE "fiscal_tax_rules" ADD CONSTRAINT "fiscal_tax_rules_version_check"
    CHECK ("version" > 0);
