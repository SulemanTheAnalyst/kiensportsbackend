import { PaymentMethod } from "@prisma/client";
import { env, isProd } from "../../config/env";
import { badRequest, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { MockGateway } from "./mock.gateway";
import { RazorpayGateway } from "./razorpay.gateway";
import type {
  PayableOrder,
  PaymentGateway,
  PaymentSession,
  WebhookEvent,
} from "./gateway.types";
import { confirmOrderPayment, failOrderPayment } from "../order/order.service";

// The gateway is selected once at application boot.
// Mock payments are never allowed in production.
const buildGateway = (): PaymentGateway => {
  if (env.PAYMENT_PROVIDER === "razorpay") {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      throw new Error(
        "PAYMENT_PROVIDER=razorpay requires RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET",
      );
    }

    return new RazorpayGateway(env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET);
  }

  if (isProd) {
    throw new Error("PAYMENT_PROVIDER=mock is not allowed in production");
  }

  return new MockGateway();
};

const gateway = buildGateway();
const settleCodCancellationRefund = async (refundId: string) => {
  await prisma.$transaction(async (tx) => {
    // First obtain the immutable payment reference.
    const reference = await tx.paymentRefund.findUnique({
      where: { id: refundId },
      select: { paymentId: true },
    });

    if (!reference) {
      throw notFound("Refund record not found");
    }

    // Serialize all settlement operations for this payment.
    await tx.$queryRaw`
      SELECT id
      FROM "Payment"
      WHERE id = ${reference.paymentId}
      FOR UPDATE
    `;

    // Re-read refund and related records after acquiring the lock.
    const refund = await tx.paymentRefund.findUnique({
      where: { id: refundId },
      include: {
        payment: {
          include: { order: true },
        },
      },
    });

    if (!refund || refund.status !== "PROCESSED") {
      return;
    }

    if (
      refund.returnRequestId !== null ||
      refund.payment.purpose !== "COD_DEPOSIT" ||
      refund.payment.order.paymentMode !== "COD" ||
      refund.payment.order.status !== "CANCELLED"
    ) {
      throw badRequest("Invalid COD cancellation refund settlement");
    }

    const total = await tx.paymentRefund.aggregate({
      where: {
        paymentId: refund.paymentId,
        status: "PROCESSED",
      },
      _sum: { amountPaise: true },
    });

    const refundedPaise = total._sum.amountPaise ?? 0;

    if (refundedPaise > refund.payment.amountPaise) {
      throw badRequest("Processed refunds exceed the captured payment amount");
    }

    if (refundedPaise === 0) {
      return;
    }

    const paymentStatus =
      refundedPaise >= refund.payment.amountPaise
        ? "REFUNDED"
        : "PARTIALLY_REFUNDED";

    await tx.payment.update({
      where: { id: refund.paymentId },
      data: { status: paymentStatus },
    });

    if (paymentStatus === "REFUNDED") {
      await tx.order.update({
        where: { id: refund.payment.orderId },
        data: { paymentStatus: "REFUNDED" },
      });
    }
  });
};

const loadCodCancellationRefund = async (refundId: string) => {
  const refund = await prisma.paymentRefund.findUnique({
    where: { id: refundId },
    include: {
      payment: {
        include: {
          order: true,
        },
      },
    },
  });

  if (!refund) {
    throw notFound("Refund record not found");
  }

  if (
    refund.returnRequestId !== null ||
    refund.payment.purpose !== "COD_DEPOSIT" ||
    refund.payment.order.paymentMode !== "COD" ||
    refund.payment.order.status !== "CANCELLED"
  ) {
    throw badRequest("This refund is not a COD cancellation deposit refund");
  }

  if (!refund.payment.webhookVerifiedAt || !refund.payment.providerPaymentId) {
    throw badRequest(
      "COD deposit must have a verified provider payment before refund recovery",
    );
  }

  if (
    refund.amountPaise <= 0 ||
    refund.amountPaise > refund.payment.amountPaise
  ) {
    throw badRequest("Invalid COD cancellation refund amount");
  }

  return refund;
};

const applyCodCancellationGatewayResult = async (
  refundId: string,
  result: {
    status: string;
    providerRefundId?: string;
  },
) => {
  const current = await prisma.paymentRefund.findUnique({
    where: { id: refundId },
    select: {
      status: true,
      providerRefundId: true,
    },
  });

  if (!current) {
    throw notFound("Refund record not found");
  }

  const incomingProviderRefundId = result.providerRefundId;
  const providerStatus = result.status.toUpperCase();

  if (
    incomingProviderRefundId &&
    current.providerRefundId &&
    incomingProviderRefundId !== current.providerRefundId
  ) {
    throw badRequest(
      "Provider refund ID conflicts with the recorded refund ID",
    );
  }

  // Terminal states must never be overwritten.
  if (["PROCESSED", "FAILED"].includes(current.status)) {
    if (current.status === "PROCESSED") {
      await settleCodCancellationRefund(refundId);
    }

    return {
      status: current.status,
      providerRefundId: current.providerRefundId,
    };
  }

  const effectiveProviderRefundId =
    incomingProviderRefundId ?? current.providerRefundId ?? undefined;

  let finalStatus: string;

  if (providerStatus === "PROCESSED" && effectiveProviderRefundId) {
    finalStatus = "PROCESSED";
  } else if (providerStatus === "FAILED") {
    finalStatus = "FAILED";
  } else if (effectiveProviderRefundId) {
    finalStatus = "PENDING";
  } else {
    finalStatus = "UNKNOWN";
  }

  // An UNKNOWN response must not downgrade an existing PENDING refund.
  if (current.status === "PENDING" && finalStatus === "UNKNOWN") {
    return {
      status: current.status,
      providerRefundId: current.providerRefundId,
    };
  }

  const update = await prisma.paymentRefund.updateMany({
    where: {
      id: refundId,
      status: current.status,
      providerRefundId: current.providerRefundId,
    },
    data: {
      status: finalStatus,
      providerRefundId: effectiveProviderRefundId,
      processedAt: finalStatus === "PROCESSED" ? new Date() : null,
      errorMessage:
        finalStatus === "UNKNOWN"
          ? "Provider refund ID missing; manual reconciliation required"
          : finalStatus === "FAILED"
            ? "Provider reported refund failure"
            : null,
    },
  });

  const latest = await prisma.paymentRefund.findUnique({
    where: { id: refundId },
    select: {
      status: true,
      providerRefundId: true,
    },
  });

  if (!latest) {
    throw notFound("Refund record not found");
  }

  if (
    effectiveProviderRefundId &&
    latest.providerRefundId &&
    latest.providerRefundId !== effectiveProviderRefundId
  ) {
    throw badRequest(
      "Provider refund ID conflicts with the recorded refund ID",
    );
  }

  if (update.count === 0) {
    logger.info(
      {
        refundId,
        currentStatus: latest.status,
        attemptedStatus: finalStatus,
      },
      "COD refund update skipped because another operation changed its state",
    );
  }

  if (latest.status === "PROCESSED") {
    await settleCodCancellationRefund(refundId);
  }

  return {
    status: latest.status,
    providerRefundId: latest.providerRefundId,
  };
};

export const paymentService = {
  providerName: () => gateway.name,

  supports: (method: PaymentMethod) => gateway.supports(method),

  // Create an online payment session for the order.
  //
  // PREPAID:
  // Payment amount = full order total.
  //
  // COD:
  // Payment amount = refundable COD deposit (₹200).
  //
  // The payment method is always UPI or CARD.
  // COD is represented by Order.paymentMode, never Payment.method.
  async createPaymentSession(order: PayableOrder): Promise<PaymentSession> {
    const payment =
      order.payments.find((p) => p.status === "CREATED") ??
      order.payments[order.payments.length - 1];

    if (!payment) {
      throw notFound("Payment record missing for order " + order.orderNumber);
    }

    if (payment.method === PaymentMethod.COD) {
      logger.error(
        {
          orderId: order.id,
          paymentId: payment.id,
        },
        "Legacy COD payment method detected",
      );

      throw badRequest(
        "COD must use an online payment method for the refundable deposit",
      );
    }

    if (!this.supports(payment.method)) {
      throw badRequest(
        "Payment method not supported by the configured provider",
      );
    }

    const session = await gateway.createOrder(order, payment);

    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        provider: session.provider,
        providerOrderId: session.providerOrderId,
      },
    });

    return session;
  },

  // Handle a verified provider webhook.
  // Returns the updated order ID.
  async handleVerifiedWebhook(event: WebhookEvent) {
    // Valid provider event, but not a payment-state event.
    if (event.status === "IGNORED") {
      logger.info(
        { event: event.raw },
        "Ignoring unsupported Razorpay webhook event",
      );

      return null;
    }
    if (!event.providerPaymentId) {
      throw badRequest("Webhook payload missing payment id");
    }

    let payment = await prisma.payment.findFirst({
      where: {
        providerPaymentId: event.providerPaymentId,
      },
    });

    if (!payment) {
      if (!event.providerOrderId) {
        logger.warn(
          {
            providerPaymentId: event.providerPaymentId,
          },
          "Webhook for unknown payment",
        );

        throw notFound("Unknown payment");
      }

      const session = await prisma.payment.findFirst({
        where: {
          providerOrderId: event.providerOrderId,
        },
        orderBy: {
          createdAt: "desc",
        },
      });

      if (!session) {
        logger.warn(
          {
            providerOrderId: event.providerOrderId,
            providerPaymentId: event.providerPaymentId,
          },
          "Webhook for unknown payment",
        );

        throw notFound("Unknown payment");
      }

      // Atomically claim the provider payment ID.
      // Only one concurrent webhook can claim this payment.
      const claim = await prisma.payment.updateMany({
        where: {
          id: session.id,
          providerPaymentId: null,
          status: {
            in: ["CREATED", "EXPIRED", "FAILED"],
          },
        },
        data: {
          providerPaymentId: event.providerPaymentId,
        },
      });

      if (claim.count === 0) {
        payment = await prisma.payment.findFirst({
          where: {
            providerPaymentId: event.providerPaymentId,
          },
        });

        if (!payment) {
          logger.warn(
            {
              providerPaymentId: event.providerPaymentId,
            },
            "Webhook payment claim failed",
          );

          throw notFound("Unknown payment");
        }
      } else {
        payment = {
          ...session,
          providerPaymentId: event.providerPaymentId,
        };
      }
    }

    // Ensure the payment belongs to the referenced provider order.
    if (
      payment.providerOrderId &&
      event.providerOrderId &&
      payment.providerOrderId !== event.providerOrderId
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: payment.providerOrderId,
          received: event.providerOrderId,
        },
        "Webhook provider order mismatch",
      );

      throw badRequest("Webhook does not match the payment order");
    }

    // The captured amount must exactly match our payment record.
    // For COD, this is the refundable deposit, not the full order value.
    if (
      event.status === "CAPTURED" &&
      event.amountPaise !== payment.amountPaise
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: payment.amountPaise,
          received: event.amountPaise,
        },
        "Webhook amount mismatch",
      );

      throw badRequest("Payment amount mismatch");
    }

    // We only accept INR payments.
    if (
      event.status === "CAPTURED" &&
      event.currency &&
      event.currency !== "INR"
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: "INR",
          received: event.currency,
        },
        "Webhook currency mismatch",
      );

      throw badRequest("Payment currency mismatch");
    }

    if (event.status === "CAPTURED") {
      return confirmOrderPayment(event.providerPaymentId);
    }

    // The order service locks the order and updates the payment attempt in
    // the same transaction as cancellation/inventory release. This prevents
    // a delayed failure webhook from downgrading a captured payment.
    await failOrderPayment(
      payment.orderId,
      "Provider reported the payment as failed",
      payment.id,
    );

    return payment.orderId;
  },

  // Process a durable refund record.
  // A refund is claimed atomically before calling the provider.
  async processRefund(refundId: string) {
    const refund = await prisma.paymentRefund.findUnique({
      where: { id: refundId },
      include: {
        payment: {
          include: {
            order: true,
          },
        },
      },
    });

    if (!refund) {
      throw notFound("Refund record not found");
    }

    if (refund.status === "PROCESSED") {
      return { status: "PROCESSED" };
    }

    if (refund.status !== "INITIATED") {
      return { status: refund.status };
    }

    const payment = refund.payment;

    if (
      payment.status !== "CAPTURED" ||
      !payment.providerPaymentId ||
      refund.amountPaise <= 0 ||
      refund.amountPaise > payment.amountPaise
    ) {
      throw badRequest("Refund does not have valid captured payment details");
    }

    // Atomic claim prevents concurrent requests from submitting
    // the same refund simultaneously.
    const claim = await prisma.paymentRefund.updateMany({
      where: {
        id: refund.id,
        status: "INITIATED",
      },
      data: {
        status: "PROCESSING",
        errorMessage: null,
      },
    });

    if (claim.count !== 1) {
      const latest = await prisma.paymentRefund.findUnique({
        where: { id: refund.id },
        select: { status: true },
      });

      return { status: latest?.status ?? "UNKNOWN" };
    }

    let providerResult: {
      status: string;
      providerRefundId?: string;
    };

    try {
      providerResult = await gateway.refund(
        payment.providerPaymentId,
        refund.amountPaise,
        refund.idempotencyKey,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown refund error";

      // A timeout or network error does not prove that the provider
      // rejected the refund. Do not automatically submit it again.
      await prisma.paymentRefund.updateMany({
        where: {
          id: refund.id,
          status: "PROCESSING",
        },
        data: {
          status: "UNKNOWN",
          errorMessage: message.slice(0, 1000),
        },
      });

      logger.error(
        {
          refundId: refund.id,
          paymentId: payment.id,
          error: message,
        },
        "Refund outcome is uncertain and requires reconciliation",
      );

      return { status: "UNKNOWN" };
    }

    const providerStatus = providerResult.status.toUpperCase();

    const finalStatus =
      providerStatus === "PROCESSED"
        ? "PROCESSED"
        : providerStatus === "FAILED"
          ? "FAILED"
          : "PENDING";

    await prisma.$transaction(async (tx) => {
      await tx.paymentRefund.update({
        where: { id: refund.id },
        data: {
          status: finalStatus,
          providerRefundId: providerResult.providerRefundId ?? null,
          processedAt: finalStatus === "PROCESSED" ? new Date() : null,
          errorMessage:
            finalStatus === "FAILED"
              ? "Provider reported refund failure"
              : null,
        },
      });

      if (finalStatus !== "PROCESSED") {
        return;
      }

      const processedTotal = await tx.paymentRefund.aggregate({
        where: {
          paymentId: payment.id,
          status: "PROCESSED",
        },
        _sum: {
          amountPaise: true,
        },
      });

      const refundedPaise = processedTotal._sum.amountPaise ?? 0;

      const paymentRefundStatus =
        refundedPaise >= payment.amountPaise
          ? "REFUNDED"
          : "PARTIALLY_REFUNDED";

      await tx.payment.update({
        where: { id: payment.id },
        data: { status: paymentRefundStatus },
      });

      // Only mark a cancelled COD order refunded after its
      // refundable deposit has actually been refunded.
      if (
        payment.purpose === "COD_DEPOSIT" &&
        payment.order.paymentMode === "COD" &&
        payment.order.status === "CANCELLED" &&
        paymentRefundStatus === "REFUNDED"
      ) {
        await tx.order.update({
          where: { id: payment.orderId },
          data: { paymentStatus: "REFUNDED" },
        });
      }
    });

    return {
      status: finalStatus,
      providerRefundId: providerResult.providerRefundId,
    };
  },

  async processCodCancellationRefund(refundId: string) {
    const refund = await loadCodCancellationRefund(refundId);

    if (refund.status === "PROCESSED") {
      await settleCodCancellationRefund(refundId);
      return { status: "PROCESSED" };
    }

    if (refund.status !== "INITIATED") {
      return { status: refund.status };
    }

    if (refund.payment.status !== "CAPTURED") {
      throw badRequest(
        "COD deposit payment must be captured before refund submission",
      );
    }

    const reserved = await prisma.paymentRefund.aggregate({
      where: {
        paymentId: refund.paymentId,
        id: { not: refund.id },
        status: {
          in: ["INITIATED", "PROCESSING", "UNKNOWN", "PENDING", "PROCESSED"],
        },
      },
      _sum: { amountPaise: true },
    });

    if (
      (reserved._sum.amountPaise ?? 0) + refund.amountPaise >
      refund.payment.amountPaise
    ) {
      throw badRequest("COD refunds would exceed the captured payment amount");
    }

    const claim = await prisma.paymentRefund.updateMany({
      where: {
        id: refund.id,
        status: "INITIATED",
      },
      data: {
        status: "PROCESSING",
        errorMessage: null,
      },
    });

    if (claim.count !== 1) {
      const latest = await prisma.paymentRefund.findUnique({
        where: { id: refund.id },
        select: { status: true },
      });

      return { status: latest?.status ?? "UNKNOWN" };
    }

    try {
      const result = await gateway.refund(
        refund.payment.providerPaymentId!,
        refund.amountPaise,
        refund.idempotencyKey,
      );

      return applyCodCancellationGatewayResult(refund.id, result);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown refund error";

      await prisma.paymentRefund.updateMany({
        where: {
          id: refund.id,
          status: "PROCESSING",
        },
        data: {
          status: "UNKNOWN",
          errorMessage: message.slice(0, 1000),
        },
      });

      logger.error(
        {
          refundId: refund.id,
          paymentId: refund.paymentId,
          error: message,
        },
        "COD cancellation refund outcome is uncertain",
      );

      return {
        status: "UNKNOWN",
        action: "MANUAL_RECONCILIATION_REQUIRED",
      };
    }
  },

  async reconcileCodCancellationRefund(refundId: string) {
    const refund = await loadCodCancellationRefund(refundId);

    if (refund.status === "PROCESSED") {
      await settleCodCancellationRefund(refundId);
      return { status: "PROCESSED" };
    }

    if (refund.status === "FAILED") {
      return { status: "FAILED" };
    }

    if (!refund.providerRefundId) {
      return {
        status: refund.status,
        action: "MANUAL_RECONCILIATION_REQUIRED",
      };
    }

    if (!["UNKNOWN", "PENDING", "PROCESSING"].includes(refund.status)) {
      return { status: refund.status };
    }

    try {
      const result = await gateway.fetchRefund(refund.providerRefundId);

      if (result.providerRefundId !== refund.providerRefundId) {
        throw badRequest(
          "Provider returned a different refund ID during reconciliation",
        );
      }

      return applyCodCancellationGatewayResult(refund.id, result);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Refund lookup failed";

      logger.error(
        {
          refundId: refund.id,
          providerRefundId: refund.providerRefundId,
          error: message,
        },
        "COD cancellation refund reconciliation failed",
      );

      return {
        status: refund.status,
        action: "RETRY_RECONCILIATION",
      };
    }
  },

  async attachCodCancellationRefundId(
    refundId: string,
    providerRefundId: string,
  ) {
    const normalizedId = providerRefundId.trim();

    if (normalizedId.length < 6 || normalizedId.length > 128) {
      throw badRequest("A valid provider refund ID is required");
    }

    const refund = await loadCodCancellationRefund(refundId);

    if (refund.status === "PROCESSED") {
      if (refund.providerRefundId === normalizedId) {
        await settleCodCancellationRefund(refundId);
        return { status: "PROCESSED" };
      }

      throw badRequest("A different provider refund ID is already recorded");
    }

    if (refund.status === "FAILED") {
      throw badRequest("A failed refund cannot be automatically recovered");
    }

    if (refund.providerRefundId && refund.providerRefundId !== normalizedId) {
      throw badRequest("A different provider refund ID is already recorded");
    }

    const validProviderId =
      refund.payment.provider === "razorpay"
        ? /^rfnd_[a-zA-Z0-9]+$/.test(normalizedId)
        : refund.payment.provider === "mock"
          ? /^mock_refund_[a-zA-Z0-9_-]+$/.test(normalizedId)
          : false;

    if (!validProviderId) {
      throw badRequest("Provider refund ID format is invalid");
    }

    if (!["UNKNOWN", "PROCESSING", "PENDING"].includes(refund.status)) {
      throw badRequest(
        `Provider refund ID cannot be attached from status ${refund.status}`,
      );
    }

    const attached = await prisma.paymentRefund.updateMany({
      where: {
        id: refund.id,
        status: refund.status,
        providerRefundId: null,
      },
      data: {
        providerRefundId: normalizedId,
        status: "PENDING",
        errorMessage: null,
      },
    });

    if (attached.count !== 1) {
      const latest = await prisma.paymentRefund.findUnique({
        where: { id: refund.id },
        select: {
          providerRefundId: true,
          status: true,
        },
      });

      if (latest?.providerRefundId !== normalizedId) {
        throw badRequest("Refund reconciliation was updated by another admin");
      }
    }

    return this.reconcileCodCancellationRefund(refundId);
  },

  // Low-level gateway refund operation.
  async refund(
    providerPaymentId: string,
    amountPaise: number,
    idempotencyKey: string,
  ) {
    return gateway.refund(providerPaymentId, amountPaise, idempotencyKey);
  },
  async fetchRefund(providerRefundId: string) {
    return gateway.fetchRefund(providerRefundId);
  },
};
