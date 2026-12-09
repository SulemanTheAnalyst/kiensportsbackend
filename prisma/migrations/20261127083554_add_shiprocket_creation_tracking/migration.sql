/*
  Warnings:

  - A unique constraint covering the columns `[shiprocketReference]` on the table `Shipment` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateEnum
CREATE TYPE "ShiprocketCreateStatus" AS ENUM ('NOT_STARTED', 'IN_PROGRESS', 'CREATED', 'UNKNOWN', 'FAILED');

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "shiprocketCreateAttemptedAt" TIMESTAMP(3),
ADD COLUMN     "shiprocketCreateError" TEXT,
ADD COLUMN     "shiprocketCreateStatus" "ShiprocketCreateStatus" NOT NULL DEFAULT 'NOT_STARTED',
ADD COLUMN     "shiprocketReference" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_shiprocketReference_key" ON "Shipment"("shiprocketReference");
