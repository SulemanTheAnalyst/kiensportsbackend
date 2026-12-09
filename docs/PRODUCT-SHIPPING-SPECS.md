# Product and parcel shipping specifications

## Data model

- `Product.weightGrams` remains the product's unit weight.
- `Product.lengthCm`, `widthCm`, and `heightCm` are structured product dimensions.
- Checkout copies weight and dimensions into `OrderItem.unit*` snapshot fields. Existing orders remain unchanged and their snapshot fields stay null.
- `Shipment.productWeightGrams` is the sum of snapshot unit weights multiplied by item quantities.
- The packing team confirms `packagingWeightGrams` and final outer parcel dimensions on the shipment.
- `Shipment.weightGrams` is calculated as product weight plus packaging weight. `packageVerifiedAt` records confirmation.

All database additions are nullable and additive. No existing product or order data is backfilled with estimates.

## Admin workflow

1. Set each product's `weightGrams`, `lengthCm`, `widthCm`, and `heightCm` using the existing admin product create/update endpoints.
2. New checkouts snapshot those values into their order items.
3. Prepare the local Shiprocket shipment using `POST /api/v1/admin/shipping/orders/:orderNumber/shiprocket/prepare`.
4. Enter the measured packaging weight and final packed outer dimensions using:

   `PATCH /api/v1/admin/shipments/:id/package`

   Example body:

   ```json
   {
     "packagingWeightGrams": 150,
     "lengthCm": 42,
     "widthCm": 30,
     "heightCm": 18
   }
   ```

5. The API calculates product weight from the immutable order-item snapshots and computes total packed weight. It records `packageVerifiedAt`.
6. The Shiprocket preparation endpoint can then return verified package measurements. It refuses to proceed if product weights or final parcel measurements are missing.

## Serviceability

`GET /api/v1/admin/shipping/serviceability` now requires the actual packed parcel values:

- `deliveryPincode`
- `cod=true|false`
- `weightKg`
- `lengthCm`
- `breadthCm`
- `heightCm`

No default package dimensions or weight are used for serviceability requests.

## Important

- Product dimensions describe the unpacked product. Shipment dimensions describe the final outer parcel.
- Do not sum product dimensions to guess parcel dimensions.
- Historical orders created before product shipping specs were populated have null snapshots. They must not be assigned guessed weights; create a fresh order after maintaining product data or handle historical-order remediation explicitly.
- Keep `SHIPROCKET_ENABLED=false` until the full live fulfilment workflow has been tested and approved.
