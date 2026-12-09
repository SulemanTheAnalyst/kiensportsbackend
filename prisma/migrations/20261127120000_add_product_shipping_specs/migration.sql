-- Add structured product, order-item snapshot and parcel shipping specifications.
-- All fields are nullable to preserve existing products and historical orders.
ALTER TABLE "Product"
  ADD COLUMN "lengthCm" DECIMAL(8,2),
  ADD COLUMN "widthCm" DECIMAL(8,2),
  ADD COLUMN "heightCm" DECIMAL(8,2);

ALTER TABLE "OrderItem"
  ADD COLUMN "unitWeightGrams" INTEGER,
  ADD COLUMN "unitLengthCm" DECIMAL(8,2),
  ADD COLUMN "unitWidthCm" DECIMAL(8,2),
  ADD COLUMN "unitHeightCm" DECIMAL(8,2);

ALTER TABLE "Shipment"
  ADD COLUMN "productWeightGrams" INTEGER,
  ADD COLUMN "packagingWeightGrams" INTEGER,
  ADD COLUMN "weightGrams" INTEGER,
  ADD COLUMN "lengthCm" DECIMAL(8,2),
  ADD COLUMN "widthCm" DECIMAL(8,2),
  ADD COLUMN "heightCm" DECIMAL(8,2),
  ADD COLUMN "packageVerifiedAt" TIMESTAMP(3);
