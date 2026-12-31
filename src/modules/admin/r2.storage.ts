import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import crypto from "crypto";
import type { DetectedMedia, StoredMedia } from "./image.storage";

const REQUIRED = [
  "R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY", "R2_PUBLIC_BASE_URL",
] as const;
const value = (name: string) => process.env[name]?.trim() || "";
const PREFIX = "kiensports/products/";
const KEY_PATTERN = /^kiensports\/products\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:jpeg|png|webp|mp4|webm|mov)$/;

export function r2PublicBase(): string | null {
  try {
    const url = new URL(value("R2_PUBLIC_BASE_URL"));
    if (url.protocol !== "https:" || url.username || url.password ||
        url.port || url.search || url.hash || url.pathname !== "/") return null;
    // The public delivery origin is not the private S3 API endpoint.
    if (url.hostname.endsWith(".r2.cloudflarestorage.com")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Names only, including invalid configuration (never credential values). */
export function missingR2Vars(): string[] {
  return REQUIRED.filter((name) => {
    if (!value(name)) return true;
    if (name === "R2_ACCOUNT_ID") return !/^[a-f0-9]{32}$/i.test(value(name));
    if (name === "R2_PUBLIC_BASE_URL") return !r2PublicBase();
    if (name === "R2_BUCKET") return !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value(name));
    return false;
  });
}

function client(): S3Client {
  if (missingR2Vars().length) throw new Error("R2 storage is not configured");
  return new S3Client({
    region: "auto",
    endpoint: `https://${value("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: value("R2_ACCESS_KEY_ID"),
      secretAccessKey: value("R2_SECRET_ACCESS_KEY"),
    },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

function mediaFormat(buffer: Buffer, detected: DetectedMedia) {
  const format = detected.kind === "mp4" && buffer.subarray(8, 12).toString("latin1") === "qt  "
    ? "mov" : detected.kind;
  const contentType = format === "mov" ? "video/quicktime"
    : `${detected.mediaType === "VIDEO" ? "video" : "image"}/${format}`;
  return { format, contentType };
}

export function parseR2Url(raw: string): { publicId: string; resourceType: "image" | "video" } | null {
  const base = r2PublicBase();
  if (!base) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== base || url.username || url.password || url.search || url.hash) return null;
    const key = url.pathname.slice(1);
    if (!KEY_PATTERN.test(key) || raw !== `${base}/${key}`) return null;
    return { publicId: key, resourceType: /\.(mp4|webm|mov)$/.test(key) ? "video" : "image" };
  } catch {
    return null;
  }
}

/** Immutable unique object keys; uploads never overwrite an existing asset. */
export async function putR2Media(buffer: Buffer, detected: DetectedMedia): Promise<StoredMedia> {
  const { format, contentType } = mediaFormat(buffer, detected);
  const id = crypto.randomUUID();
  const key = `${PREFIX}${id}.${format}`;
  const s3 = client();
  try {
    await s3.send(new PutObjectCommand({
      Bucket: value("R2_BUCKET"),
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
    }), { abortSignal: AbortSignal.timeout(detected.mediaType === "VIDEO" ? 120_000 : 30_000) });
    return {
      url: `${r2PublicBase()}/${key}`,
      publicId: key,
      resourceType: detected.mediaType === "VIDEO" ? "video" : "image",
      format,
    };
  } finally {
    s3.destroy();
  }
}

export async function deleteR2Media(ref: { publicId: string; resourceType: string }): Promise<void> {
  if (!KEY_PATTERN.test(ref.publicId)) return;
  const expectedType = /\.(mp4|webm|mov)$/.test(ref.publicId) ? "video" : "image";
  if (ref.resourceType !== expectedType) return;
  const s3 = client();
  try {
    await s3.send(new DeleteObjectCommand({
      Bucket: value("R2_BUCKET"),
      Key: ref.publicId,
    }), { abortSignal: AbortSignal.timeout(30_000) });
  } finally {
    s3.destroy();
  }
}
