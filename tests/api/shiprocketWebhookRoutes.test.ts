import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { env } from "../../src/config/env";

describe("Shiprocket tracking webhook routes", () => {
  let app: import("express").Express;
  const originalToken = env.SHIPROCKET_WEBHOOK_TOKEN;
  const token = "test-carrier-webhook-token";

  beforeAll(async () => {
    env.SHIPROCKET_WEBHOOK_TOKEN = token;
    const { createApp } = await import("../../src/app");
    app = createApp();
  });

  afterAll(async () => {
    env.SHIPROCKET_WEBHOOK_TOKEN = originalToken;
    const { prisma } = await import("../../src/lib/prisma");
    await prisma.$disconnect();
  });

  it.each([
    "/api/v1/webhooks/carrier-updates",
    "/api/v1/webhooks/carrier-updates/carrier-updates",
  ])("requires authentication and handles tracking events at %s", async (path) => {
    const missing = await request(app).post(path).send({});
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .post(path)
      .set("x-api-key", "incorrect-token")
      .send({});
    expect(invalid.status).toBe(401);

    const malformed = await request(app)
      .post(path)
      .set("x-api-key", token)
      .send({});
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBe("Invalid tracking payload");

    const unknown = await request(app)
      .post(path)
      .set("x-api-key", token)
      .send({ awb: "test-" + randomUUID(), current_status: "Delivered" });
    expect(unknown.status).toBe(200);
    expect(unknown.body.data).toMatchObject({
      acknowledged: true,
      matched: false,
      reason: "UNKNOWN_AWB",
    });
  });

  it("refuses tracking requests when no webhook token is configured", async () => {
    env.SHIPROCKET_WEBHOOK_TOKEN = "";
    try {
      const res = await request(app)
        .post("/api/v1/webhooks/carrier-updates")
        .set("x-api-key", token)
        .send({});
      expect(res.status).toBe(503);
    } finally {
      env.SHIPROCKET_WEBHOOK_TOKEN = token;
    }
  });
});
