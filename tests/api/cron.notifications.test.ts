import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

vi.mock(
  "../../src/modules/notifications/notifications",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/modules/notifications/notifications")
      >();

    return {
      ...actual,
      flushOutbox: vi.fn(),
    };
  },
);

run("notification cron endpoint", () => {
  let app: import("express").Express;
  let flushOutboxMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();

    vi.stubEnv("CRON_SECRET", "test-cron-secret-0123456789-abcdef");
    const notifications =
      await import("../../src/modules/notifications/notifications");
    flushOutboxMock = vi.mocked(notifications.flushOutbox);
    flushOutboxMock.mockResolvedValue(undefined);
    const { createApp } = await import("../../src/app");
    app = createApp();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("rejects requests without an authorization header", async () => {
    const response = await request(app).post(
      "/api/v1/cron/notifications/flush",
    );

    expect(response.status).toBe(401);
    expect(flushOutboxMock).not.toHaveBeenCalled();
  });

  it("rejects an incorrect cron secret", async () => {
    const response = await request(app)
      .post("/api/v1/cron/notifications/flush")
      .set("Authorization", "Bearer incorrect-secret");

    expect(response.status).toBe(401);
    expect(flushOutboxMock).not.toHaveBeenCalled();
  });

  it("processes the notification outbox with the correct secret", async () => {
    const response = await request(app)
      .post("/api/v1/cron/notifications/flush")
      .set("Authorization", "Bearer test-cron-secret-0123456789-abcdef");

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      status: "COMPLETED",
      job: "NOTIFICATION_OUTBOX",
    });
    expect(flushOutboxMock).toHaveBeenCalledTimes(1);
  });

  it("returns 503 when the cron secret is not configured", async () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.resetModules();

    const { createApp } = await import("../../src/app");
    app = createApp();
    const response = await request(app)
      .post("/api/v1/cron/notifications/flush")
      .set("Authorization", "Bearer test-cron-secret-0123456789-abcdef");
    expect(response.status).toBe(503);
    expect(flushOutboxMock).not.toHaveBeenCalled();
  });

  it("passes processing errors to the error handler", async () => {
    flushOutboxMock.mockRejectedValueOnce(
      new Error("Notification processing failed"),
    );

    const response = await request(app)
      .post("/api/v1/cron/notifications/flush")
      .set("Authorization", "Bearer test-cron-secret-0123456789-abcdef");
    expect(response.status).toBe(500);
    expect(flushOutboxMock).toHaveBeenCalledTimes(1);
  });
});
