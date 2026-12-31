# Commerce launch checks

Deploy the backend first: run `npx prisma migrate deploy` against the intended database after backup. Deploy the frontend only after the API is ready. No test or production data is copied or reset by these changes.

## Coupons and returns
- Coupon validation uses the authenticated account and checkout email; amounts are exact rupees (up to two decimals), with all calculations persisted in integer paise. A prepaid checkout needs at least INR 1. Do not issue a coupon that creates an unsupported free checkout.
- Return eligibility uses the configured return window and recorded delivery event/date. Missing historical delivery or discount allocation requires support review.
- Admin inspects, prepares the refund (no transfer), then explicitly issues a gateway refund or records an already-completed manual transfer. Unknown gateway attempts require reconciliation via the existing provider ID, not a second payment. Returned goods are not automatically restocked; inspect and adjust inventory intentionally.

## Shiprocket
- Set credentials and exact pickup location and PIN. Keep `SHIPROCKET_ENABLED=false` until configured.
- With actual catalog product weights/dimensions, prepare a paid order, confirm packed measurements, quote, create external order, select courier/assign AWB, book pickup, generate label and manifest. Verify the merchant wallet and displayed payable amounts before actual courier booking. Webhook remains the source of tracking statuses; creating an AWB/pickup does not mark an order shipped.
- Keep `SHIPROCKET_PARTIAL_COD_ENABLED=false` until a controlled order confirms that seller_cod_charge and partial_cod_collected result in exactly the KIEN outstanding COD balance (including discounts). If not verified, use prepaid-only checkout or a documented manual COD process. Do not issue an AWB on an unverified collectible amount.
- `SHIPROCKET_CHECKOUT_SERVICEABILITY_ENABLED=false` until the pickup settings and product shipping specs are verified. The preliminary checkout estimate stacks item heights, uses the maximum length/width, adds the configured packaging grams, and verifies the requested payment method. Actual packed dimensions must still be measured for fulfilment.
- No automatic external POST retries: uncertain create/action results lock the shipment. Check the Shiprocket dashboard and reconcile before any follow-up. The current release does not provide an automated unlock, remote cancellation or reverse-shipment flow. Handle those cases through Shiprocket support/dashboard, and reconcile KIEN before making changes.
- Test with controlled live order and approved spend: coupon with paise, COD (only after validation), courier quote, AWB, pickup, label, manifest, webhook, return, refunds and cancellation. Tests use fake or mocked services and do not prove actual account configuration.

API contract references: https://apidocs.shiprocket.in/api/v1/ops/createOrder/ , https://apidocs.shiprocket.in/api/v1/ops/assignAwb/ , https://apidocs.shiprocket.in/api/v1/ops/requestPickup/ , https://apidocs.shiprocket.in/api/v1/ops/generateLabel/ , https://apidocs.shiprocket.in/api/v1/ops/createManifest/
