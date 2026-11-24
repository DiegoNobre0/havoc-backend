-- CreateEnum
CREATE TYPE "FiscalEnvironment" AS ENUM ('HOMOLOGACAO', 'PRODUCAO');
CREATE TYPE "FiscalDocumentStatus" AS ENUM ('PENDING', 'AUTHORIZED', 'REJECTED', 'CANCELLED', 'ERROR', 'PROCESSING');

-- AlterTable
ALTER TABLE "products"
    ADD COLUMN "cest" TEXT,
    ADD COLUMN "origin" INTEGER,
    ADD COLUMN "csosn" TEXT,
    ADD COLUMN "pis_cst" TEXT,
    ADD COLUMN "cofins_cst" TEXT,
    ADD COLUMN "taxable_unit" TEXT;

-- CreateTable
CREATE TABLE "fiscal_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "externalCompanyId" TEXT NOT NULL,
    "environment" "FiscalEnvironment" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "fiscal_documents" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "model" INTEGER NOT NULL DEFAULT 65,
    "environment" "FiscalEnvironment" NOT NULL,
    "status" "FiscalDocumentStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "number" TEXT,
    "series" TEXT,
    "accessKey" TEXT,
    "protocol" TEXT,
    "sefazStatus" TEXT,
    "sefazReason" TEXT,
    "xmlBase64" TEXT,
    "pdfBase64" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_settings_externalCompanyId_key" ON "fiscal_settings"("externalCompanyId");
CREATE UNIQUE INDEX "fiscal_documents_orderId_key" ON "fiscal_documents"("orderId");
CREATE UNIQUE INDEX "fiscal_documents_idempotencyKey_key" ON "fiscal_documents"("idempotencyKey");
CREATE UNIQUE INDEX "fiscal_documents_accessKey_key" ON "fiscal_documents"("accessKey");
CREATE INDEX "fiscal_documents_status_createdAt_idx" ON "fiscal_documents"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Fiscal constraints
ALTER TABLE "products" ADD CONSTRAINT "products_origin_check" CHECK ("origin" IS NULL OR "origin" BETWEEN 0 AND 8);
ALTER TABLE "fiscal_documents" ADD CONSTRAINT "fiscal_documents_model_check" CHECK ("model" = 65);
