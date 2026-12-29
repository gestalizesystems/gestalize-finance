-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "pendingChannels" TEXT[] DEFAULT ARRAY[]::TEXT[];
