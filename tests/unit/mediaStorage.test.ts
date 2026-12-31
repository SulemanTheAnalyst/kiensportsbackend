import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  destroyImage, imageStorageConfigured, missingStorageVars, parseStoredUrl,
  storageProvider, uploadMedia,
} from "../../src/modules/admin/image.storage";

import { putR2Media } from "../../src/modules/admin/r2.storage";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(8)]);
const base = "https://media.example.com";
const key = "kiensports/products/12345678-1234-1234-1234-123456789abc.png";
const legacy = "https://res.cloudinary.com/demo/image/upload/v123/kiensports/products/foo.png";

describe("media storage provider compatibility", () => {
  beforeEach(() => {
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", "r2");
    vi.stubEnv("MEDIA_STORAGE_DELETE_ENABLED", "false");
    vi.stubEnv("R2_ACCOUNT_ID", "a".repeat(32));
    vi.stubEnv("R2_BUCKET", "test-media");
    vi.stubEnv("R2_ACCESS_KEY_ID", "test-access");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");
    vi.stubEnv("R2_PUBLIC_BASE_URL", base);
    vi.stubEnv("CLOUDINARY_CLOUD_NAME", "demo");
    vi.stubEnv("CLOUDINARY_API_KEY", "test-key");
    vi.stubEnv("CLOUDINARY_API_SECRET", "test-secret");
    vi.stubEnv("CLOUDINARY_FOLDER_NAME", "kiensports/products");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("defaults to Cloudinary and never falls back when R2 is selected but incomplete", () => {
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", undefined);
    expect(storageProvider()).toBe("cloudinary");
    expect(imageStorageConfigured()).toBe(true);
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", "r2");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", " ");
    expect(missingStorageVars()).toEqual(["R2_SECRET_ACCESS_KEY"]);
    expect(imageStorageConfigured()).toBe(false);
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", "typo");
    expect(storageProvider()).toBeNull();
    expect(missingStorageVars()).toEqual(["MEDIA_STORAGE_PROVIDER"]);
  });

  it("rejects invalid or private public-origin configuration", () => {
    vi.stubEnv("R2_PUBLIC_BASE_URL", "http://media.example.com");
    expect(missingStorageVars()).toContain("R2_PUBLIC_BASE_URL");
    vi.stubEnv("R2_PUBLIC_BASE_URL", "https://account.r2.cloudflarestorage.com");
    expect(imageStorageConfigured()).toBe(false);
    vi.stubEnv("R2_PUBLIC_BASE_URL", base + "/folder");
    expect(imageStorageConfigured()).toBe(false);
  });

  it("uses correct immutable object keys and MIME types for images/videos", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const image = await uploadMedia(PNG, "wrong-extension.exe", "IMAGE");
    const video = await uploadMedia(MP4, "wrong-image.png", "VIDEO");
    expect(image.url).toMatch(/^https:\/\/media\.example\.com\/kiensports\/products\/[a-f0-9-]+\.png$/);
    expect(image.resourceType).toBe("image");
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

  it("uses deterministic content-addressed migration keys", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const a = await putR2Media(PNG, { kind: "png", mediaType: "IMAGE" }, true);
    const b = await putR2Media(PNG, { kind: "png", mediaType: "IMAGE" }, true);
    expect(a.publicId).toMatch(/^kiensports\/products\/[a-f0-9]{64}\.png$/);
    expect(a).toEqual(b);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("recognizes only exact owned media URLs, independently of selected provider", () => {
    expect(parseStoredUrl(base + "/" + key)).toEqual({ provider: "r2", publicId: key, resourceType: "image" });
    expect(parseStoredUrl(legacy)).toEqual({ provider: "cloudinary", publicId: "kiensports/products/foo", resourceType: "image" });
    for (const url of [
      base + ".evil.com/" + key, base + "/other/file.png",
      base + "/" + key + "?version=1", "https://evil.com/" + key,
      "https://res.cloudinary.com/other/image/upload/v1/kiensports/products/foo.png",
      "https://res.cloudinary.com/demo/image/upload/w_300/v1/kiensports/products/foo.png",
    ]) expect(parseStoredUrl(url)).toBeNull();
  });

  it("retains objects by default; enabled deletion is routed by owned URL, not upload provider", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const ref = { url: base + "/" + key, publicId: key, resourceType: "image" };
    await destroyImage(ref);
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv("MEDIA_STORAGE_DELETE_ENABLED", "true");
    await destroyImage({ ...ref, publicId: "another-object" });
    await destroyImage({ ...ref, url: "https://evil.com/" + key });
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", "cloudinary");
    await destroyImage(ref);
    const cmd = send.mock.calls[0][0] as unknown as DeleteObjectCommand;
    expect(cmd).toBeInstanceOf(DeleteObjectCommand);
    expect(cmd.input).toMatchObject({ Bucket: "test-media", Key: key });
    vi.stubEnv("MEDIA_STORAGE_PROVIDER", "r2");
    await destroyImage({ url: legacy, publicId: "kiensports/products/foo", resourceType: "image" });
    expect(fetch).toHaveBeenCalledWith("https://api.cloudinary.com/v1_1/demo/image/destroy", expect.any(Object));
  });
});
