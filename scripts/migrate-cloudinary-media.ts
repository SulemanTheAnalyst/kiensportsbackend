/**
 * Copy existing product media from the configured Cloudinary cloud to R2.
 * Default: report only. --apply requires a new local JSONL rollback manifest.
 * Does not delete any Cloudinary objects or modify other tables.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { detectMediaType, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from "../src/modules/admin/image.storage";
import { missingR2Vars, parseR2Url, putR2Media } from "../src/modules/admin/r2.storage";

const cloud = process.env.CLOUDINARY_CLOUD_NAME?.trim();
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const manifest = args.find(a => a.startsWith("--manifest="))?.slice("--manifest=".length);
const limitArg = args.find(a => a.startsWith("--limit="))?.slice("--limit=".length);
const limit = limitArg === undefined ? Infinity : Number(limitArg);
const prisma = new PrismaClient();
class MigrationError extends Error {}

function cloudinarySource(raw: string): boolean {
  if (!cloud) return false;
  try {
    const u = new URL(raw);
    return u.origin === "https://res.cloudinary.com" && !u.username && !u.password &&
      !u.search && !u.hash &&
      (u.pathname.startsWith(`/${cloud}/image/upload/`) ||
       u.pathname.startsWith(`/${cloud}/video/upload/`));
  } catch { return false; }
}

async function download(url: string, maxBytes: number): Promise<{ buffer: Buffer; contentType: string }> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new MigrationError(`Download failed: HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel();
    throw new MigrationError("Download exceeds size limit");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new MigrationError("Download exceeds size limit");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks), contentType: response.headers.get("content-type") ?? "" };
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  if (!cloud) throw new MigrationError("CLOUDINARY_CLOUD_NAME is required");
  if (!process.env.DATABASE_URL) throw new MigrationError("DATABASE_URL is required");
  if (args.some(a => a !== "--apply" && !a.startsWith("--manifest=") && !a.startsWith("--limit=")) ||
      (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) ||
      (limitArg !== undefined && !Number.isFinite(limit))) {
    throw new MigrationError("Usage: npm run media:migrate-r2 -- [--apply --manifest=PATH] [--limit=N]");
  }
  if (apply && !manifest) throw new MigrationError("--apply requires --manifest=PATH (new file)");
  if (apply && missingR2Vars().length) throw new MigrationError("Missing/invalid R2 variables: " + missingR2Vars().join(", "));
  const rows = await prisma.productImage.findMany({
    select: { id: true, url: true, publicId: true, resourceType: true, format: true, mediaType: true },
    orderBy: { id: "asc" },
  });
  const groups = new Map<string, typeof rows>();
  let alreadyR2 = 0, other = 0;
  for (const row of rows) {
    if (parseR2Url(row.url)) { alreadyR2++; continue; }
    if (!cloudinarySource(row.url)) { other++; continue; }
    const group = groups.get(row.url) ?? [];
    group.push(row);
    groups.set(row.url, group);
  }
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", totalRows: rows.length,
    cloudinaryRows: [...groups.values()].reduce((n, g) => n + g.length, 0),
    uniqueCloudinaryUrls: groups.size, alreadyR2, other, selectedUrls: Math.min(limit, groups.size) }));
  if (!apply) return;
  // Exclusive creation, restrictive permissions. Persist the before/after
  // record before touching the DB; a crash leaves sufficient rollback data.
  const fd = openSync(manifest!, "wx", 0o600);
  const record = (entry: unknown) => {
    writeFileSync(fd, JSON.stringify(entry) + "\n");
    fsyncSync(fd);
  };
  let copied = 0, changed = 0, failed = 0, conflicts = 0;
  try {
    for (const [url, group] of [...groups].slice(0, limit)) {
      try {
        const { buffer } = await download(url, MAX_VIDEO_BYTES);
        const detected = detectMediaType(buffer);
        if (!detected || buffer.length > (detected.mediaType === "IMAGE" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES) ||
            group.some(row => row.mediaType !== detected.mediaType)) {
          throw new MigrationError("Unsupported media, size limit or row media type mismatch");
        }
        const stored = await putR2Media(buffer, detected, true);
        // Confirm the actual public URL works AND returns identical content.
        const verified = await download(stored.url, buffer.length);
        if (verified.buffer.length !== buffer.length || hash(verified.buffer) !== hash(buffer) ||
            !verified.contentType.startsWith(stored.resourceType + "/")) {
          throw new MigrationError("Public R2 verification failed");
        }
        record({ type: "prepared", before: group, after: stored, sha256: hash(buffer) });
        const updates = await prisma.$transaction(group.map(row => prisma.productImage.updateMany({
          where: { id: row.id, url: row.url, publicId: row.publicId, resourceType: row.resourceType,
            format: row.format, mediaType: row.mediaType },
          data: { url: stored.url, publicId: stored.publicId, resourceType: stored.resourceType, format: stored.format },
        })));
        const updatedIds = group.filter((_, i) => updates[i].count === 1).map(row => row.id);
        record({ type: "updated", url: stored.url, ids: updatedIds });
        copied++;
        changed += updatedIds.length;
        conflicts += group.length - updatedIds.length;
      } catch (err) {
        // Only controlled messages are safe; SDK/DB errors may contain credentials.
        failed++;
        const reason = err instanceof MigrationError ? err.message : "Provider, database or manifest operation failed";
        record({ type: "failed", ids: group.map(row => row.id), reason });
        console.error("Media group failed:", reason, "(see manifest).");
      }
    }
  } finally {
    closeSync(fd);
  }
  console.log(JSON.stringify({ copied, changed, failed, conflicts }));
  if (failed || conflicts) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof MigrationError ? err.message : "Migration stopped. Verify arguments, database connection, R2 configuration and manifest path.");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
