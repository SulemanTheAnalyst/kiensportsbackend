import { describe, expect, it, vi, beforeEach } from "vitest";

process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET =
  process.env.JWT_ACCESS_SECRET || "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || "unit-test-refresh-secret";
process.env.PAYMENT_PROVIDER = "mock";

const sendMock = vi.fn();

const resendConstructorMock = vi.fn().mockImplementation(() => ({
  emails: { send: sendMock },
}));

vi.mock("resend", () => ({
  Resend: resendConstructorMock,
}));

vi.mock("../../src/lib/prisma", () => ({
  prisma: {
    orderStatusEvent: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
  },
}));

import { prisma as prismaMock } from "../../src/lib/prisma";

describe("email service", () => {
  beforeEach(() => {
    sendMock.mockReset();
    resendConstructorMock.mockClear();
    vi.resetModules();

    (
      prismaMock.orderStatusEvent.findFirst as ReturnType<typeof vi.fn>
    ).mockReset();

    (
      prismaMock.orderStatusEvent.create as ReturnType<typeof vi.fn>
    ).mockReset();
  });

  it("simulates email acceptance in test mode without contacting Resend", async () => {
    process.env.RESEND_API_KEY = "re_test_key";

    const { sendEmail } = await import("../../src/modules/email/email.service");

    const result = await sendEmail({
      to: "customer@example.com",
      subject: "Test",
      html: "<p>Test</p>",
      text: "Test",
    });

    expect(result.accepted).toBe(true);
    expect(result.providerId).toBe("test-email-accepted");
    expect(sendMock).not.toHaveBeenCalled();
    expect(resendConstructorMock).not.toHaveBeenCalled();
  });

  it("does not create a marker when the send failed", async () => {
    const { sendOrderEmailOnce } =
      await import("../../src/modules/email/email.service");

    const { prisma } = await import("../../src/lib/prisma");

    (
      prisma.orderStatusEvent.findFirst as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);

    (
      prisma.orderStatusEvent.create as ReturnType<typeof vi.fn>
    ).mockResolvedValue({});

    const send = vi.fn().mockResolvedValue({
      accepted: false,
      error: "PROVIDER_FAILURE",
    });

    const result = await sendOrderEmailOnce(
      "ORDER_SHIPPED",
      "order-1",
      undefined,
      send,
    );

    expect(result.accepted).toBe(false);
    expect(prisma.orderStatusEvent.create).not.toHaveBeenCalled();
  });

  it("does not send twice for the same order email kind", async () => {
    const { sendOrderEmailOnce } =
      await import("../../src/modules/email/email.service");

    const { prisma } = await import("../../src/lib/prisma");

    (prisma.orderStatusEvent.findFirst as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "marker" });

    (
      prisma.orderStatusEvent.create as ReturnType<typeof vi.fn>
    ).mockResolvedValue({});

    const send = vi.fn().mockResolvedValue({
      accepted: true,
      providerId: "test-email-accepted",
    });

    const first = await sendOrderEmailOnce(
      "ORDER_CONFIRMED",
      "order-1",
      undefined,
      send,
    );

    expect(first.accepted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(prisma.orderStatusEvent.create).toHaveBeenCalledTimes(1);

    const sendAgain = vi.fn();

    const second = await sendOrderEmailOnce(
      "ORDER_CONFIRMED",
      "order-1",
      undefined,
      sendAgain,
    );

    expect(second.skipped).toBe(true);
    expect(sendAgain).not.toHaveBeenCalled();
  });
});
