ALTER TABLE "Shipment"
  ADD COLUMN "shiprocketAction" TEXT,
  ADD COLUMN "shiprocketActionStatus" TEXT,
  ADD COLUMN "shiprocketActionError" TEXT,
  ADD COLUMN "shiprocketManifestUrl" TEXT,
  ADD COLUMN "shiprocketPickupRequestedAt" TIMESTAMP(3);
