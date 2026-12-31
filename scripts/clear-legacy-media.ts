/**
 * Remove obsolete test-media references only. No network/storage API calls.
 * Dry-run by default; an explicit hostname, expected row count and new local
 * backup manifest are required before deleting anything.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { isLegacyMediaUrl } from "./legacy-media-selection";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const hosts = new Set(args.filter(a => a.startsWith("--host=")).map(a => a.slice(7).toLowerCase()));
const manifest = args.find(a => a.startsWith("--manifest="))?.slice(11);
const countArg = args.find(a => a.startsWith("--expected-count="))?.slice(17);
const expectedCount = countArg === undefined ? NaN : Number(countArg);
const prisma = new PrismaClient();
class CleanupError extends Error {}

async function main() {
  if (args.some(a => a !== "--apply" && !a.startsWith("--host=") &&
      !a.startsWith("--manifest=") && !a.startsWith("--expected-count=")) ||
      !hosts.size || [...hosts].some(h => !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(h))) {
    throw new CleanupError("Usage: npm run media:clear-legacy -- --host=OLD_HOST [--apply --expected-count=N --manifest=NEW_PATH]");
  }
  if (!process.env.DATABASE_URL) throw new CleanupError("DATABASE_URL is required");
  if (apply && (!manifest || countArg === undefined || !/^\d+$/.test(countArg) ||
      !Number.isSafeInteger(expectedCount))) {
    throw new CleanupError("--apply requires --expected-count=N from the dry-run and a new --manifest=PATH");
  }
  // Prevent accidental cleanup of the new media host. Require its origin
  // to be configured for an actual deletion, even if R2 is not yet live.
  const r2Base = process.env.R2_PUBLIC_BASE_URL?.trim();
  if (apply && !r2Base) throw new CleanupError("Set R2_PUBLIC_BASE_URL before applying cleanup");
  if (r2Base) {
    let hostname: string;
    try {
      const u = new URL(r2Base);
      if (u.protocol !== "https:" || u.pathname !== "/" || u.search || u.hash || u.username || u.password || u.port) throw new Error();
      hostname = u.hostname;
    } catch {
      throw new CleanupError("R2_PUBLIC_BASE_URL must be a valid HTTPS origin");
    }
    if (hosts.has(hostname)) throw new CleanupError("Refusing to remove references from the configured R2 host");
  }
  const rows = await prisma.productImage.findMany({ orderBy: { id: "asc" } });
  const matching = rows.filter(row => isLegacyMediaUrl(row.url, hosts));
  const remainingImageProducts = new Set(rows.filter(row =>
    row.mediaType === "IMAGE" && !isLegacyMediaUrl(row.url, hosts)).map(row => row.productId));
  const affected = new Set(matching.map(row => row.productId));
  const withoutImage = [...affected].filter(id => !remainingImageProducts.has(id)).length;
  console.log(JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    hosts: [...hosts], totalMediaRows: rows.length, matchingRows: matching.length,
    affectedProducts: affected.size, affectedProductsWithoutRemainingImage: withoutImage,
  }));
  if (!apply) return;
  if (matching.length !== expectedCount) throw new CleanupError("Matching row count changed; rerun the dry-run and review");
  if (!matching.length) return;

  // Save full rows before deletion. Exclusive creation avoids overwriting a
  // previous backup and mode 0600 keeps the manifest private.
  const fd = openSync(manifest!, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ hosts: [...hosts], createdAt: new Date().toISOString(), rows: matching }, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const deleted = await prisma.$transaction(async tx => {
    let count = 0;
    for (let i = 0; i < matching.length; i += 100) {
      const batch = matching.slice(i, i + 100);
      const result = await tx.productImage.deleteMany({
        where: { OR: batch.map(row => ({
          id: row.id, url: row.url, productId: row.productId, mediaType: row.mediaType,
          publicId: row.publicId, resourceType: row.resourceType, format: row.format,
          alt: row.alt, colorName: row.colorName, sortOrder: row.sortOrder,
        })) },
      });
      if (result.count !== batch.length) throw new CleanupError("A media row changed; deletion rolled back. Rerun the dry-run.");
      count += result.count;
    }
    return count;
  }, { timeout: 60_000 });
  console.log(JSON.stringify({ deletedMediaRows: deleted, productsDeleted: 0, storageObjectsCopied: 0 }));
}

main().catch((error: unknown) => {
  console.error(error instanceof CleanupError ? error.message : "Cleanup stopped; verify the database connection and manifest path.");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
