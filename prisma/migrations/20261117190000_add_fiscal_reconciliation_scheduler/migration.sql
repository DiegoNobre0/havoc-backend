-- AlterTable
ALTER TABLE "fiscal_documents"
    ADD COLUMN "reconciliationAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "nextReconciliationAt" TIMESTAMP(3),
    ADD COLUMN "reconciliationClaimToken" TEXT,
    ADD COLUMN "reconciliationClaimUntil" TIMESTAMP(3);

-- Existing inconclusive work becomes immediately eligible while terminal documents remain unscheduled.
UPDATE "fiscal_documents"
SET "nextReconciliationAt" = CASE
    WHEN "status" IN ('PENDING', 'PROCESSING', 'UNKNOWN')
      OR "cancellationStatus" IN ('PROCESSING', 'UNKNOWN')
    THEN "updatedAt"
    ELSE NULL
END;

-- CreateIndex
CREATE INDEX "fiscal_documents_status_nextReconciliationAt_idx"
    ON "fiscal_documents"("status", "nextReconciliationAt");
CREATE INDEX "fiscal_documents_cancellationStatus_nextReconciliationAt_idx"
    ON "fiscal_documents"("cancellationStatus", "nextReconciliationAt");
