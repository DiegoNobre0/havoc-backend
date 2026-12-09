-- AlterTable
ALTER TABLE "cash_sessions"
ADD COLUMN "countedBreakdown" JSONB,
ADD COLUMN "paymentConference" JSONB;
