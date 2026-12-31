import { deleteR2Media, missingR2Vars, parseR2Url, putR2Media } from "./r2.storage";

// Product uploads live exclusively in Cloudflare R2. PostgreSQL stores
// the HTTPS URL and object metadata, not file bytes or credentials.
// Required server-side environment variables are listed in .env.example.

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB per image
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100 MB per video

export type MediaType = "IMAGE" | "VIDEO";
/** Discriminated so a mediaType check narrows the detected kind. */
export type DetectedMedia =
  | { kind: "jpeg" | "png" | "webp"; mediaType: "IMAGE" }
  | { kind: "mp4" | "webm"; mediaType: "VIDEO" };

export interface StoredMedia {
  url: string;
  publicId: string;
  resourceType: "image" | "video";
  format: string;
}

/** Reference to a stored asset, used for safe destruction. */
export interface StoredMediaRef {
  url: string;
  publicId: string | null;
  resourceType: string | null;
}

export interface StorageImpl {
  configured(): boolean;
  upload(
    buffer: Buffer,
    filename: string,
    mediaType: MediaType,
  ): Promise<StoredMedia>;
  destroy(ref: { publicId: string; resourceType: string }): Promise<void>;
}

export const missingStorageVars = missingR2Vars;

const r2Impl: StorageImpl = {
  configured: () => missingR2Vars().length === 0,
  async upload(buffer, _filename, mediaType) {
    const detected = detectMediaType(buffer);
    if (!detected || detected.mediaType !== mediaType) throw new Error("Unsupported media");
    return putR2Media(buffer, detected);
  },
  destroy: deleteR2Media,
};

let testImpl: StorageImpl | null = null;
const activeStorage = () => testImpl ?? r2Impl;

/** Test seam: inject a fake storage implementation. */
export const __setStorageForTests = (next: StorageImpl | null): void => {
  testImpl = next;
};

// Size limits are read through these helpers so tests can exercise the
// oversize guards without shipping multi-megabyte fixtures through CI.
let limits = { image: MAX_IMAGE_BYTES, video: MAX_VIDEO_BYTES };
export const __setMediaLimitsForTests = (
  next: { image?: number; video?: number } | null,
): void => {
  limits = {
    image: next?.image ?? MAX_IMAGE_BYTES,
    video: next?.video ?? MAX_VIDEO_BYTES,
  };
};
export const maxImageBytes = (): number => limits.image;
export const maxVideoBytes = (): number => limits.video;

export const imageStorageConfigured = (): boolean => activeStorage().configured();
export const parseStoredUrl = parseR2Url;
export const isOurStorageUrl = (url: string): boolean => parseR2Url(url) !== null;

/**
 * Detect the real media type from magic bytes. Never trust the filename or
 * the browser-supplied Content-Type.
 */
export function detectMediaType(buf: Buffer): DetectedMedia | null {
  if (buf.length < 12) return null;
  // Images
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return { kind: "jpeg", mediaType: "IMAGE" };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return { kind: "png", mediaType: "IMAGE" };
  if (
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return { kind: "webp", mediaType: "IMAGE" };
  }
  // Videos
  if (buf.subarray(4, 8).toString("latin1") === "ftyp")
    return { kind: "mp4", mediaType: "VIDEO" }; // MP4/MOV container
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return { kind: "webm", mediaType: "VIDEO" }; // EBML header (WebM/MKV)
  }
  return null;
}

/** Backwards-compatible image-only detection (used by the legacy /images route). */
export function detectImageType(buf: Buffer): "jpeg" | "png" | "webp" | null {
  const detected = detectMediaType(buf);
  return detected && detected.mediaType === "IMAGE" ? detected.kind : null;
}

export const uploadMedia = async (
  buffer: Buffer,
  filename: string,
  mediaType: MediaType,
): Promise<StoredMedia> => {
  const impl = activeStorage();
  if (!impl.configured()) throw new Error("R2 storage is not configured");
  return impl.upload(buffer, filename, mediaType);
};

/**
 * Best-effort deletion of an unreferenced object in our R2 bucket.
 * The caller checks remaining product references. Verify the URL belongs
 * to our configured media origin and matches the stored metadata.
 * External URLs and invalid/mismatched references are never deleted.
 */
export const destroyImage = async (ref: StoredMediaRef): Promise<void> => {
  try {
    if (testImpl) {
      const resolved = ref.publicId && ref.resourceType
        ? { publicId: ref.publicId, resourceType: ref.resourceType }
        : parseR2Url(ref.url);
      if (resolved) await testImpl.destroy(resolved);
      return;
    }
    const resolved = parseR2Url(ref.url);
    if (!resolved || (ref.publicId && ref.publicId !== resolved.publicId) ||
        (ref.resourceType && ref.resourceType !== resolved.resourceType)) return;
    if (r2Impl.configured()) await r2Impl.destroy(resolved);
  } catch {
    // SDK errors can contain request metadata; do not log credentials or URLs.
    console.error("R2 media destroy failed (ignored, asset retained)");
  }
};
