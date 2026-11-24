-- CreateEnum
CREATE TYPE "FiscalIssuanceAttemptStatus" AS ENUM (
    'PENDING',
    'PROCESSING',
    'AUTHORIZED',
    'REJECTED',
    'ERROR',
    'UNKNOWN'
);

-- CreateTable
CREATE TABLE "fiscal_issuance_attempts" (
    "id" UUID NOT NULL,
    "fiscalDocumentId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "status" "FiscalIssuanceAttemptStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "environment" "FiscalEnvironment" NOT NULL,
    "externalCompanyId" TEXT NOT NULL,
    "requestHash" TEXT,
    "number" TEXT,
    "series" TEXT,
    "accessKey" TEXT,
    "protocol" TEXT,
    "sefazStatus" TEXT,
    "sefazReason" TEXT,
    "xmlBase64" TEXT,
    "pdfBase64" TEXT,
    "errorMessage" TEXT,
    "requestedById" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_issuance_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_issuance_attempts_sequence_check" CHECK ("sequence" > 0),
    CONSTRAINT "fiscal_issuance_attempts_requestHash_check"
        CHECK ("requestHash" IS NULL OR "requestHash" ~ '^[0-9a-f]{64}$')
);

-- Backfill one immutable issuance attempt for every existing document. Legacy ERROR is
-- deliberately UNKNOWN because the old model cannot prove whether transmission occurred.
INSERT INTO "fiscal_issuance_attempts" (
    "id",
    "fiscalDocumentId",
    "sequence",
    "status",
    "idempotencyKey",
    "environment",
    "externalCompanyId",
    "requestHash",
    "number",
    "series",
    "accessKey",
    "protocol",
    "sefazStatus",
    "sefazReason",
    "xmlBase64",
    "pdfBase64",
    "errorMessage",
    "completedAt",
    "createdAt",
    "updatedAt"
)
SELECT
    CONCAT(
        SUBSTRING(MD5('fiscal-attempt:' || "id") FROM 1 FOR 8), '-',
        SUBSTRING(MD5('fiscal-attempt:' || "id") FROM 9 FOR 4), '-',
        SUBSTRING(MD5('fiscal-attempt:' || "id") FROM 13 FOR 4), '-',
        SUBSTRING(MD5('fiscal-attempt:' || "id") FROM 17 FOR 4), '-',
        SUBSTRING(MD5('fiscal-attempt:' || "id") FROM 21 FOR 12)
    )::UUID,
    "id",
    1,
    CASE "status"
        WHEN 'CANCELLED' THEN 'AUTHORIZED'::"FiscalIssuanceAttemptStatus"
        WHEN 'ERROR' THEN 'UNKNOWN'::"FiscalIssuanceAttemptStatus"
        ELSE "status"::text::"FiscalIssuanceAttemptStatus"
    END,
    "idempotencyKey",
    "environment",
    "externalCompanyId",
    NULL,
    "number",
    "series",
    "accessKey",
    "protocol",
    "sefazStatus",
    "sefazReason",
    "xmlBase64",
    "pdfBase64",
    "errorMessage",
    CASE
        WHEN "status" IN ('PENDING', 'PROCESSING') THEN NULL
        ELSE "updatedAt"
    END,
    "createdAt",
    "updatedAt"
FROM "fiscal_documents";

-- The legacy model could not prove whether ERROR happened before or after transmission.
-- Keep the aggregate conservative as well, so only reconciliation is available.
UPDATE "fiscal_documents"
SET "status" = 'UNKNOWN'
WHERE "status" = 'ERROR';

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_issuance_attempts_idempotencyKey_key"
    ON "fiscal_issuance_attempts"("idempotencyKey");
CREATE UNIQUE INDEX "fiscal_issuance_attempts_fiscalDocumentId_sequence_key"
    ON "fiscal_issuance_attempts"("fiscalDocumentId", "sequence");
CREATE INDEX "fiscal_issuance_attempts_fiscalDocumentId_createdAt_idx"
    ON "fiscal_issuance_attempts"("fiscalDocumentId", "createdAt");
CREATE INDEX "fiscal_issuance_attempts_status_createdAt_idx"
    ON "fiscal_issuance_attempts"("status", "createdAt");
CREATE INDEX "fiscal_issuance_attempts_requestedById_idx"
    ON "fiscal_issuance_attempts"("requestedById");

-- AddForeignKey
ALTER TABLE "fiscal_issuance_attempts"
    ADD CONSTRAINT "fiscal_issuance_attempts_fiscalDocumentId_fkey"
    FOREIGN KEY ("fiscalDocumentId") REFERENCES "fiscal_documents"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fiscal_issuance_attempts"
    ADD CONSTRAINT "fiscal_issuance_attempts_requestedById_fkey"
    FOREIGN KEY ("requestedById") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
