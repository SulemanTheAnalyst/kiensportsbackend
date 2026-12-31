# Cloudflare R2 product media

R2 is the only upload and object deletion provider. Existing database
media columns are unchanged: the URL points to the public media domain
and publicId stores the R2 object key. No legacy media files are copied.

## Configure R2

Set these variables on the backend hosting service, never in Vite or Git:

| Variable | Value |
|---|---|
| R2_ACCOUNT_ID | Cloudflare account ID |
| R2_BUCKET | R2 bucket name |
| R2_ACCESS_KEY_ID | Bucket-scoped R2 S3 access key ID |
| R2_SECRET_ACCESS_KEY | Matching R2 secret key |
| R2_PUBLIC_BASE_URL | HTTPS custom media origin, e.g. https://media.example.com |

Use a bucket-scoped Object Read & Write token. The SDK uses the account S3
endpoint, region auto and path-style addressing. The custom domain serves
public images and videos. Remove all CLOUDINARY_* variables from the hosted
environment after deploying this release. No provider-switch variable or
Cloudinary credentials are needed. Health and admin system health report
configuration, not live connectivity.

## Cutover smoke test

Deploy the R2-only release with its new environment variables. Log in as
admin, upload a JPEG/PNG and a web-ready MP4/WebM, add them to a product,
save, reopen the edit page and verify the public storefront gallery.
Verify the HTTPS URLs, MIME types and video seeking. File limits are
5 MB per image and 100 MB per video. R2 does not transcode; prefer
browser-compatible MP4/H.264 or WebM (MOV playback varies). Product
media removal retains the existing best-effort cleanup behavior for
unreferenced, verified objects in our R2 bucket.

## Discard old test-media references (no copy)

Back up PostgreSQL and pause admin media editing before cleanup. The
one-time script removes only ProductImage records whose URLs match
explicit hostnames. It does not download, upload, or delete remote
objects, delete products/orders/customers/inventory, modify historical
audit logs, or change unrelated URLs (e.g. seed images on other hosts).

Dry-run against the intended database:

```sh
npm run media:clear-legacy -- --host=res.cloudinary.com
```

Review `matchingRows`, `affectedProducts` and
`affectedProductsWithoutRemainingImage`. If the old account used a
custom delivery domain or alternate hostname, add another `--host`
argument only for the verified old hostname. The configured R2 host
is explicitly protected. The script requires the exact matching count
from the dry-run before applying. Replace N with that count and use a
new secure manifest path outside the repository:

```sh
npm run media:clear-legacy -- --host=res.cloudinary.com --apply --expected-count=N --manifest=/secure/path/legacy-media-backup.json
```

The manifest contains the full original rows (private; keep it secure).
The database deletion is transactional and checks that each row is
unchanged. No old assets are uploaded to R2. Products that no longer
have a photo will use the storefront fallback until fresh media is
uploaded via the admin panel. Re-run the dry-run and ensure zero
matching rows, then check the live catalogue.

## Retire the old account

Confirm the R2-only release works, all intended old references are gone,
and the Cloudinary credentials are removed from backend hosting and any
CI secrets. Verify no other project uses the same account. Only then
delete the old account in the Cloudinary dashboard. Historical audit
records may mention old URLs, but are not used for product delivery.
