import { createHmac, timingSafeEqual } from "crypto";
import Razorpay from "razorpay";
import { Payment, PaymentMethod, Prisma } from "@prisma/client";
import type {
  PayableOrder,
  PaymentGateway,
  PaymentSession,
  WebhookEvent,
} from "./gateway.types";

// Reads the secret directly from process.env so the gateway is testable
// without booting the full validated environment.
const webhookSecret = () => process.env.PAYMENT_WEBHOOK_SECRET || "";

// Razorpay driver. Credentials come only from environment variables.
// Webhook signature: HMAC-SHA256(rawBody, PAYMENT_WEBHOOK_SECRET).
//
// The SDK client is created lazily: webhook SIGNATURE VERIFICATION never
// talks to the Razorpay API and must not require API keys. The webhook
// route constructs this gateway purely to verify signatures, and the app
// boots (and tests run) with PAYMENT_PROVIDER=mock where no Razorpay keys
// exist. The Razorpay SDK constructor throws on a missing key_id, so a
// eagerly-created client would break signature verification in that setup.
export class RazorpayGateway implements PaymentGateway {
  name = "razorpay";
  private keyId: string;
  private keySecret: string;
  private client: Razorpay | null = null;

  constructor(keyId: string, keySecret: string) {
    this.keyId = keyId;
    this.keySecret = keySecret;
  }

  // Only createOrder/refund need the API client; create it on first use so
  // verification-only instances work without credentials.
  private getClient(): Razorpay {
    if (!this.client) {
      this.client = new Razorpay({
        key_id: this.keyId,
        key_secret: this.keySecret,
      });
    }
    return this.client;
  }

  supports(method: PaymentMethod): boolean {
    return method !== PaymentMethod.COD; // COD is not gateway-captured
  }

  async createOrder(
    order: PayableOrder,
    payment: Payment,
  ): Promise<PaymentSession> {
    const rpOrder = await this.getClient().orders.create({
      amount: payment.amountPaise,
      currency: "INR",
      receipt: order.orderNumber,
      notes: { orderId: order.id, paymentId: payment.id },
    });
    return {
      provider: this.name,
      providerOrderId: rpOrder.id,
      checkoutPayload: {
        keyId: process.env.RAZORPAY_KEY_ID || "", // public key id - safe for the browser
        orderId: rpOrder.id,
        amount: payment.amountPaise,
        currency: "INR",
        name: "KIEN Sports",
      },
    };
  }
  verifyWebhook(
    rawBody: Buffer,
    signature: string | undefined,
    _headers: Record<string, string | string[] | undefined> = {},
  ): WebhookEvent | null {
    if (!signature) return null;

    const expected = createHmac("sha256", webhookSecret())
      .update(rawBody)
      .digest("hex");

    const a = Buffer.from(expected);
    const b = Buffer.from(signature);

    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return null;
    }

    let parsed: {
      event?: string;
      payload?: {
        payment?: {
          entity?: {
            id?: unknown;
            order_id?: unknown;
            status?: unknown;
            amount?: unknown;
            currency?: unknown;
          };
        };
      };
    };

    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }

    // Only process payment events that affect payment state.
    // Other valid Razorpay events must not be interpreted as failures.
    if (
      parsed.event !== "payment.captured" &&
      parsed.event !== "payment.failed"
    ) {
      return {
        providerOrderId: null,
        providerPaymentId: null,
        status: "IGNORED",
        amountPaise: 0,
        currency: null,
        raw: { event: parsed.event },
      };
    }

    const entity = parsed.payload?.payment?.entity;

    if (
      !entity ||
      typeof entity.id !== "string" ||
      typeof entity.order_id !== "string" ||
      typeof entity.status !== "string" ||
      typeof entity.amount !== "number" ||
      !Number.isSafeInteger(entity.amount) ||
      entity.amount < 0
    ) {
      return null;
    }

    const expectedStatus =
      parsed.event === "payment.captured" ? "captured" : "failed";

    // The event name and payment entity status must agree.
    if (entity.status !== expectedStatus) {
      return null;
    }

    return {
      providerOrderId: entity.order_id,
      providerPaymentId: entity.id,
      status: parsed.event === "payment.captured" ? "CAPTURED" : "FAILED",
      amountPaise: entity.amount,
      currency: typeof entity.currency === "string" ? entity.currency : null,
      raw: { event: parsed.event },
    };
  }

  async refund(
    providerPaymentId: string,
    amountPaise: number,
    idempotencyKey: string,
  ): Promise<{ status: string; providerRefundId?: string }> {
    if (!/^[a-zA-Z0-9_-]{10,}$/.test(idempotencyKey)) {
      throw new Error("Invalid Razorpay refund idempotency key");
    }

    const credentials = Buffer.from(`${this.keyId}:${this.keySecret}`).toString(
      "base64",
    );

    const response = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(providerPaymentId)}/refund`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
          "X-Refund-Idempotency": idempotencyKey,
        },
        body: JSON.stringify({
          amount: amountPaise,
        }),
      },
    );

    const result = (await response.json()) as {
      id?: string;
      status?: string;
      payment_id?: string;
      amount?: number;
      currency?: string;
      error?: { description?: string; code?: string };
    };

    if (!response.ok) {
      throw new Error(
        `Razorpay refund failed (${response.status}): ${
          result.error?.description ?? "Unknown provider error"
        }`,
      );
    }

    if (result.payment_id !== providerPaymentId || result.amount !== amountPaise || result.currency !== "INR") {
      throw new Error("Razorpay refund response does not match the requested payment or amount; reconciliation required.");
    }
    return {
      status: result.status ?? "PENDING",
      providerRefundId: result.id,
    };
  }
  async fetchRefund(
    providerRefundId: string,
  ): Promise<{ status: string; providerRefundId: string; providerPaymentId: string; amountPaise: number; currency: string }> {
    if (!/^rfnd_[a-zA-Z0-9]+$/.test(providerRefundId)) {
      throw new Error("Invalid Razorpay refund ID");
    }

    const credentials = Buffer.from(`${this.keyId}:${this.keySecret}`).toString(
      "base64",
    );

    const response = await fetch(
      `https://api.razorpay.com/v1/refunds/${encodeURIComponent(providerRefundId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
        },
      },
    );

    const result = (await response.json()) as {
      id?: string;
      status?: string;
      payment_id?: string;
      amount?: number;
      currency?: string;
      error?: { description?: string };
    };

    if (!response.ok || result.id !== providerRefundId || !result.status || !result.payment_id || !Number.isSafeInteger(result.amount) || result.amount! < 0 || result.currency !== "INR") {
      throw new Error(
        `Razorpay refund lookup failed (${response.status}): ${
          result.error?.description ?? "Invalid refund response"
        }`,
      );
    }

    return {
      status: result.status,
      providerRefundId: result.id,
      providerPaymentId: result.payment_id!,
      amountPaise: result.amount!,
      currency: result.currency!,
    };
  }
}
