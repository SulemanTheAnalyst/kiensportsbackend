import { PaymentMethod } from '@prisma/client';
import { env, isProd } from '../../config/env';
import { badRequest, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { MockGateway } from './mock.gateway';
import { RazorpayGateway } from './razorpay.gateway';
import type {
  PayableOrder,
  PaymentGateway,
  PaymentSession,
  WebhookEvent,
} from './gateway.types';
import {
  confirmOrderPayment,
  failOrderPayment,
} from '../order/order.service';

// The gateway is selected once at application boot.
// Mock payments are never allowed in production.
const buildGateway = (): PaymentGateway => {
  if (env.PAYMENT_PROVIDER === 'razorpay') {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      throw new Error(
        'PAYMENT_PROVIDER=razorpay requires RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET',
      );
    }

    return new RazorpayGateway(
      env.RAZORPAY_KEY_ID,
      env.RAZORPAY_KEY_SECRET,
    );
  }

  if (isProd) {
    throw new Error(
      'PAYMENT_PROVIDER=mock is not allowed in production',
    );
  }

  return new MockGateway();
};

const gateway = buildGateway();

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
  async createPaymentSession(
    order: PayableOrder,
  ): Promise<PaymentSession> {
    const payment =
      order.payments.find((p) => p.status === 'CREATED') ??
      order.payments[order.payments.length - 1];

    if (!payment) {
      throw notFound(
        'Payment record missing for order ' + order.orderNumber,
      );
    }

    if (payment.method === PaymentMethod.COD) {
      logger.error(
        {
          orderId: order.id,
          paymentId: payment.id,
        },
        'Legacy COD payment method detected',
      );

      throw badRequest(
        'COD must use an online payment method for the refundable deposit',
      );
    }

    if (!this.supports(payment.method)) {
      throw badRequest(
        'Payment method not supported by the configured provider',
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
    if (event.status === 'IGNORED') {
      logger.info(
        { event: event.raw },
        'Ignoring unsupported Razorpay webhook event',
      );

      return null;
    }
    if (!event.providerPaymentId) {
      throw badRequest('Webhook payload missing payment id');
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
          'Webhook for unknown payment',
        );

        throw notFound('Unknown payment');
      }

      const session = await prisma.payment.findFirst({
        where: {
          providerOrderId: event.providerOrderId,
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      if (!session) {
        logger.warn(
          {
            providerOrderId: event.providerOrderId,
            providerPaymentId: event.providerPaymentId,
          },
          'Webhook for unknown payment',
        );

        throw notFound('Unknown payment');
      }

      // Atomically claim the provider payment ID.
      // Only one concurrent webhook can claim this payment.
      const claim = await prisma.payment.updateMany({
        where: {
          id: session.id,
          providerPaymentId: null,
          status: {
            in: ['CREATED', 'EXPIRED', 'FAILED'],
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
            'Webhook payment claim failed',
          );

          throw notFound('Unknown payment');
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
        'Webhook provider order mismatch',
      );

      throw badRequest(
        'Webhook does not match the payment order',
      );
    }

    // The captured amount must exactly match our payment record.
    // For COD, this is the refundable deposit, not the full order value.
    if (
      event.status === 'CAPTURED' &&
      event.amountPaise !== payment.amountPaise
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: payment.amountPaise,
          received: event.amountPaise,
        },
        'Webhook amount mismatch',
      );

      throw badRequest('Payment amount mismatch');
    }

    // We only accept INR payments.
    if (
      event.status === 'CAPTURED' &&
      event.currency &&
      event.currency !== 'INR'
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: 'INR',
          received: event.currency,
        },
        'Webhook currency mismatch',
      );

      throw badRequest('Payment currency mismatch');
    }

    if (event.status === 'CAPTURED') {
      return confirmOrderPayment(event.providerPaymentId);
    }

    // Verified failure: mark the payment attempt failed and release
    // the inventory reservation through the order service.
    await prisma.payment.update({
      where: {
        id: payment.id,
      },
      data: {
        status: 'FAILED',
      },
    });

    await failOrderPayment(
      payment.orderId,
      'Provider reported the payment as failed',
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
      throw notFound('Refund record not found');
    }

    if (refund.status === 'PROCESSED') {
      return { status: 'PROCESSED' };
    }

    if (refund.status !== 'INITIATED') {
      return { status: refund.status };
    }

    const payment = refund.payment;

    if (
      payment.status !== 'CAPTURED' ||
      !payment.providerPaymentId ||
      refund.amountPaise <= 0 ||
      refund.amountPaise > payment.amountPaise
    ) {
      throw badRequest(
        'Refund does not have valid captured payment details',
      );
    }

    // Atomic claim prevents concurrent requests from submitting
    // the same refund simultaneously.
    const claim = await prisma.paymentRefund.updateMany({
      where: {
        id: refund.id,
        status: 'INITIATED',
      },
      data: {
        status: 'PROCESSING',
        errorMessage: null,
      },
    });

    if (claim.count !== 1) {
      const latest = await prisma.paymentRefund.findUnique({
        where: { id: refund.id },
        select: { status: true },
      });

      return { status: latest?.status ?? 'UNKNOWN' };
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
        error instanceof Error ? error.message : 'Unknown refund error';

      // A timeout or network error does not prove that the provider
      // rejected the refund. Do not automatically submit it again.
      await prisma.paymentRefund.updateMany({
        where: {
          id: refund.id,
          status: 'PROCESSING',
        },
        data: {
          status: 'UNKNOWN',
          errorMessage: message.slice(0, 1000),
        },
      });

      logger.error(
        {
          refundId: refund.id,
          paymentId: payment.id,
          error: message,
        },
        'Refund outcome is uncertain and requires reconciliation',
      );

      return { status: 'UNKNOWN' };
    }

    const providerStatus = providerResult.status.toUpperCase();

    const finalStatus =
      providerStatus === 'PROCESSED'
        ? 'PROCESSED'
        : providerStatus === 'FAILED'
          ? 'FAILED'
          : 'PENDING';

    await prisma.$transaction(async (tx) => {
      await tx.paymentRefund.update({
        where: { id: refund.id },
        data: {
          status: finalStatus,
          providerRefundId: providerResult.providerRefundId ?? null,
          processedAt:
            finalStatus === 'PROCESSED' ? new Date() : null,
          errorMessage:
            finalStatus === 'FAILED'
              ? 'Provider reported refund failure'
              : null,
        },
      });

      if (finalStatus !== 'PROCESSED') {
        return;
      }

      const processedTotal = await tx.paymentRefund.aggregate({
        where: {
          paymentId: payment.id,
          status: 'PROCESSED',
        },
        _sum: {
          amountPaise: true,
        },
      });

      const refundedPaise = processedTotal._sum.amountPaise ?? 0;

      const paymentRefundStatus =
        refundedPaise >= payment.amountPaise
          ? 'REFUNDED'
          : 'PARTIALLY_REFUNDED';

      await tx.payment.update({
        where: { id: payment.id },
        data: { status: paymentRefundStatus },
      });

      // Only mark a cancelled COD order refunded after its
      // refundable deposit has actually been refunded.
      if (
        payment.purpose === 'COD_DEPOSIT' &&
        payment.order.paymentMode === 'COD' &&
        payment.order.status === 'CANCELLED' &&
        paymentRefundStatus === 'REFUNDED'
      ) {
        await tx.order.update({
          where: { id: payment.orderId },
          data: { paymentStatus: 'REFUNDED' },
        });
      }
    });

    return {
      status: finalStatus,
      providerRefundId: providerResult.providerRefundId,
    };
  },

  // Low-level gateway refund operation.
  async refund(
    providerPaymentId: string,
    amountPaise: number,
    idempotencyKey: string,
  ) {
    return gateway.refund(
      providerPaymentId,
      amountPaise,
      idempotencyKey,
    );
  },
  async fetchRefund(providerRefundId: string) {
    return gateway.fetchRefund(providerRefundId);
  },
  };