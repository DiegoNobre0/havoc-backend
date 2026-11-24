-- CreateEnum
CREATE TYPE "FiscalCancellationStatus" AS ENUM ('PROCESSING', 'CONFIRMED', 'REJECTED', 'UNKNOWN');

-- AlterEnum
ALTER TYPE "FiscalDocumentStatus" ADD VALUE IF NOT EXISTS 'UNKNOWN';

-- AlterTable
ALTER TABLE "fiscal_documents"
    ADD COLUMN "externalCompanyId" TEXT,
    ADD COLUMN "cancellationStatus" "FiscalCancellationStatus",
    ADD COLUMN "cancellationReason" TEXT,
    ADD COLUMN "cancellationIdempotencyKey" TEXT,
    ADD COLUMN "cancellationProtocol" TEXT,
    ADD COLUMN "cancellationSefazStatus" TEXT,
    ADD COLUMN "cancellationSefazReason" TEXT,
    ADD COLUMN "cancellationXmlBase64" TEXT,
    ADD COLUMN "cancellationPdfBase64" TEXT,
    ADD COLUMN "cancelledAt" TIMESTAMP(3),
    ADD COLUMN "lastReconciledAt" TIMESTAMP(3);

UPDATE "fiscal_documents"
SET "externalCompanyId" = (
    SELECT "externalCompanyId"
    FROM "fiscal_settings"
    WHERE "id" = 'singleton'
)
WHERE "externalCompanyId" IS NULL;

ALTER TABLE "fiscal_documents"
    ALTER COLUMN "externalCompanyId" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_documents_cancellationIdempotencyKey_key"
    ON "fiscal_documents"("cancellationIdempotencyKey");
