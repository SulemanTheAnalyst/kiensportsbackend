# Product media storage: Cloudinary → R2

New uploads support either provider without changing the API or database schema.
Existing HTTPS image/video URLs continue to render as stored. R2 is object
storage, not an image transformation or video transcoding service; upload
web-ready media (JPEG/PNG/WebP, preferably MP4/H.264 or WebM for video). Keep the
existing 5 MB image / 100 MB video limits. MOV files are stored as QuickTime
but playback support varies by browser.

## 1. Configure without switching live uploads

Set the environment variables on the backend (not in Vite or GitHub):

| Variable | Value |
|---|---|
| MEDIA_STORAGE_PROVIDER | cloudinary (default), then r2 at cutover |
| MEDIA_STORAGE_DELETE_ENABLED | false throughout migration |
| R2_ACCOUNT_ID | Cloudflare account ID |
| R2_BUCKET | R2 bucket name |
| R2_ACCESS_KEY_ID | bucket-scoped R2 S3 access key ID |
| R2_SECRET_ACCESS_KEY | matching R2 secret key |
| R2_PUBLIC_BASE_URL | HTTPS custom media origin, e.g. https://media.example.com |

Use an R2 Object Read & Write API token scoped to this bucket. The SDK uses
the account S3 endpoint, region auto, and path-style addressing. A custom
domain connected to the bucket serves the public objects; do not use the
private S3 endpoint as the public origin. Keep the Cloudinary credentials
and assets in place. The health endpoint and admin system health only
check configuration; they do not verify connectivity.

## 2. Smoke-test on staging

Set MEDIA_STORAGE_PROVIDER=r2 and restart the staging backend. Log in as
admin; upload one JPEG/PNG and one MP4/WebM, add to a product, save, reopen
the edit page, and verify the product gallery and video playback. Verify
the public HTTPS URLs return the correct MIME types, and MP4 seeking works.
The browser loads media directly; no R2 credentials or frontend environment
variables are necessary.

## 3. Copy existing product media (optional separate cutover)

Back up PostgreSQL first and retain Cloudinary. Run the script from the
backend repository with the environment pointing to the intended database.
Pause admin product-media editing during the copy. Dry-run only reads
ProductImage rows and reports counts; it does not contact either provider.

```sh
npm run media:migrate-r2
```

Rows outside the configured Cloudinary cloud/direct public delivery path
(including query-string URLs) are counted as other and left unchanged.
Review them separately. The script copies the currently delivered bytes,
not necessarily the original if the URL includes a Cloudinary transformation.
Unsupported or oversized assets, mismatched media types, and inaccessible
files are skipped; process them manually if necessary.

For a pilot, supply a **new** manifest path outside the repository.
This uploads, verifies the public R2 bytes, and updates matching rows.

```sh
npm run media:migrate-r2 -- --apply --limit=1 --manifest=/secure/path/r2-pilot.jsonl
```

After validating the pilot in the storefront, repeat without the limit:

```sh
npm run media:migrate-r2 -- --apply --manifest=/secure/path/r2-full.jsonl
```

The migration groups identical URLs, writes content-addressed object keys,
checks SHA-256 of the public response, and compare-and-swaps only matching
rows. The JSONL manifest contains the before/after mapping, including
original media metadata and updated row IDs. Keep it private. A rerun
skips already migrated URLs. Review failed/conflicting rows and the final
dry-run counts before considering the copy complete. The script does not
rewrite source code/static assets or any other table.

## 4. Cut over and rollback

After testing, switch MEDIA_STORAGE_PROVIDER=r2 for new uploads and restart
the backend. Existing Cloudinary and R2 URLs can coexist. Leave
MEDIA_STORAGE_DELETE_ENABLED=false until you have completed a retention and
reference audit; deleting product/media rows still works, but physical
objects are retained. This intentionally changes the previous automatic
Cloudinary cleanup behavior to avoid accidental loss during migration.

To roll back new uploads, set MEDIA_STORAGE_PROVIDER=cloudinary and restart.
R2 URLs already saved remain usable while the R2 custom domain stays live.
If restoring migrated references is necessary, use the backup/manifest to
restore only rows still matching their migrated URL/metadata, preserving
subsequent edits. Do not restore an entire older database over live orders.
No Cloudinary objects are deleted by the migration. Remove old storage only
after a separate retention review and validation.
