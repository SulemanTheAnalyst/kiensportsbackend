import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  destroyImage, imageStorageConfigured, missingStorageVars, parseStoredUrl, uploadMedia,
} from "../../src/modules/admin/image.storage";
import { isLegacyMediaUrl } from "../../scripts/legacy-media-selection";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(8)]);
const base = "https://media.example.com";
const key = "kiensports/products/12345678-1234-1234-1234-123456789abc.png";

describe("R2-only media storage", () => {
  beforeEach(() => {
    vi.stubEnv("R2_ACCOUNT_ID", "a".repeat(32));
    vi.stubEnv("R2_BUCKET", "test-media");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test-access");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("R2_PUBLIC_BASE_URL", base);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("requires R2 config and cannot fall back to another provider", async () => {
    expect(imageStorageConfigured()).toBe(true);
    vi.stubEnv("R2_SECRET_ACCESS_KEY", " ");
    expect(missingStorageVars()).toEqual(["R2_SECRET_ACCESS_KEY"]);
    expect(imageStorageConfigured()).toBe(false);
    const send = vi.spyOn(S3Client.prototype, "send");
    await expect(uploadMedia(PNG, "photo.png", "IMAGE")).rejects.toThrow("R2 storage is not configured");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects invalid or private public-origin configuration", () => {
    vi.stubEnv("R2_PUBLIC_BASE_URL", "http://media.example.com");
    expect(missingStorageVars()).toContain("R2_PUBLIC_BASE_URL");
    vi.stubEnv("R2_PUBLIC_BASE_URL", "https://account.r2.cloudflarestorage.com");
    expect(imageStorageConfigured()).toBe(false);
    vi.stubEnv("R2_PUBLIC_BASE_URL", base + "/folder");
    expect(imageStorageConfigured()).toBe(false);
  });

  it("uses unique immutable object keys and detected MIME types", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const image = await uploadMedia(PNG, "wrong-extension.exe", "IMAGE");
    const video = await uploadMedia(MP4, "wrong-image.png", "VIDEO");
    const another = await uploadMedia(PNG, "another.png", "IMAGE");
    expect(image.url).toMatch(/^https:\/\/media\.example\.com\/kiensports\/products\/[a-f0-9-]+\.png$/);
    expect(image.resourceType).toBe("image");
    expect(image.publicId).not.toEqual(another.publicId);
    expect(video.url.endsWith(".mp4")).toBe(true);
    expect(video.resourceType).toBe("video");
    const imgCmd = send.mock.calls[0][0] as unknown as PutObjectCommand;
    const videoCmd = send.mock.calls[1][0] as unknown as PutObjectCommand;
    expect(imgCmd).toBeInstanceOf(PutObjectCommand);
    expect(imgCmd.input).toMatchObject({ Bucket: "test-media", Key: image.publicId, ContentType: "image/png", Body: PNG });
    expect(videoCmd.input).toMatchObject({ ContentType: "video/mp4", Key: video.publicId, Body: MP4 });
    expect(imgCmd.input.CacheControl).toContain("immutable");
    await expect(uploadMedia(PNG, "clip.mp4", "VIDEO")).rejects.toThrow("Unsupported media");
  });

  it("recognizes only exact owned R2 URLs", () => {
    expect(parseStoredUrl(base + "/" + key)).toEqual({ publicId: key, resourceType: "image" });
    for (const url of [
      base + ".evil.com/" + key, base + "/other/file.png",
      base + "/" + key + "?version=1", "https://evil.com/" + key,
      "https://res.cloudinary.com/demo/image/upload/v123/kiensports/products/foo.png",
    ]) expect(parseStoredUrl(url)).toBeNull();
  });

  it("deletes only verified owned R2 objects and never contacts old storage", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const fetch = vi.spyOn(globalThis, "fetch");
    const ref = { url: base + "/" + key, publicId: key, resourceType: "image" };
    await destroyImage({ ...ref, publicId: "another-object" });
    await destroyImage({ ...ref, url: "https://evil.com/" + key });
    await destroyImage({ url: "https://res.cloudinary.com/demo/image/upload/v123/kiensports/products/foo.png", publicId: "kiensports/products/foo", resourceType: "image" });
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    await destroyImage(ref);
    const cmd = send.mock.calls[0][0] as unknown as DeleteObjectCommand;
    expect(cmd).toBeInstanceOf(DeleteObjectCommand);
    expect(cmd.input).toMatchObject({ Bucket: "test-media", Key: key });
  });
});

describe("legacy test-media cleanup selection", () => {
  const hosts = new Set(["res.cloudinary.com", "legacy.example.com"]);
  it("matches only explicitly selected exact delivery hosts, including transformed URLs", () => {
    expect(isLegacyMediaUrl("https://res.cloudinary.com/demo/image/upload/w_300/v1/test.png", hosts)).toBe(true);
    expect(isLegacyMediaUrl("https://legacy.example.com/product.mp4", hosts)).toBe(true);
    for (const url of [
      "https://res.cloudinary.com.evil.com/test.png",
      "https://res.cloudinary.com@evil.com/test.png",
      "https://media.example.com/test.png",
      "https://images.unsplash.com/test.png",
      "not a URL",
    ]) expect(isLegacyMediaUrl(url, hosts)).toBe(false);
  });
});
