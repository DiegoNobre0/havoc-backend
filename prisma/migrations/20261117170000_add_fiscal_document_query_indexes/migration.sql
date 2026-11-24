-- CreateIndex
CREATE INDEX "fiscal_documents_createdAt_idx" ON "fiscal_documents"("createdAt");

-- CreateIndex
CREATE INDEX "fiscal_documents_environment_createdAt_idx" ON "fiscal_documents"("environment", "createdAt");
