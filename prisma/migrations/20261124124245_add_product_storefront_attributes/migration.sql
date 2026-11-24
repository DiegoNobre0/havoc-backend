-- DropIndex
DROP INDEX "products_fiscalProfile_idx";

-- DropIndex
DROP INDEX "products_fiscalStatus_idx";

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "brand" TEXT,
ADD COLUMN     "compare_at_price" DECIMAL(10,2),
ADD COLUMN     "flavor" TEXT,
ADD COLUMN     "size_label" TEXT;
