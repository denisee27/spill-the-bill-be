-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "flawNotes" TEXT,
ADD COLUMN     "hasFlaws" BOOLEAN,
ADD COLUMN     "productCondition" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "flawNotes" TEXT,
ADD COLUMN     "hasFlaws" BOOLEAN;
