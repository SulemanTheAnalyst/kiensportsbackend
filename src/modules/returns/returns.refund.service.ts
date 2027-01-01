import { badRequest, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import type { RefundLookup } from "../payment/gateway.types";
import { paymentService } from "../payment/payment.service";
import { canTransitionOrderStatus } from "../order/order.transitions";

type GatewayRefundStatus =
  "INITIATED" | "PROCESSING" | "PENDING" | "UNKNOWN" | "PROCESSED" | "FAILED";

type ManualRefundMethod = "UPI" | "BANK_TRANSFER";

type RefundPlanResult = {
  returnRequestId: string;
  status: string;
  totalRefundPaise: number;
  gatewayRefund: null | {
    id: string;
    amountPaise: number;
    status: string;
    providerRefundId: string | null;
  };
  manualRefund: null | {
    id: string;
    amountPaise: number;
    status: string;
    method: string | null;
    transactionReference: string | null;
  };
};

const ACTIVE_GATEWAY_REFUND_STATUSES = [
  "INITIATED",
  "PROCESSING",
  "PENDING",
  "UNKNOWN",
  "PROCESSED",
];

const assertPaise = (amount: number, label: string) => {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw badRequest(`${label} must be a non-negative integer amount in paise`);
  }
};

const roundRatio = (amount: number, numerator: number, denominator: number) => {
  assertPaise(amount, "Refund amount");
  assertPaise(numerator, "Refund ratio numerator");
  assertPaise(denominator, "Refund ratio denominator");
  if (denominator <= 0) throw badRequest("Invalid original payment split");

  const scaled = BigInt(amount) * BigInt(numerator);
  const rounded = (scaled + BigInt(denominator) / 2n) / BigInt(denominator);
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) {
    throw badRequest("Refund allocation exceeds the safe integer range");
  }
  return result;
};

const isVerifiedCapturedPayment = (payment: {
  status: string;
  providerPaymentId: string | null;
  webhookVerifiedAt: Date | null;
}) =>
  (payment.status === "CAPTURED" || payment.status === "PARTIALLY_REFUNDED") &&
  Boolean(payment.providerPaymentId) &&
  payment.webhookVerifiedAt !== null;

const getPlanResult = (request: {
  id: string;
  status: string;
  refundAmountPaise: number;
  paymentRefund: {
    id: string;
    amountPaise: number;
    status: string;
    providerRefundId: string | null;
  } | null;
  manualRefund: {
    id: string;
    amountPaise: number;
    status: string;
    method: string | null;
    transactionReference: string | null;
  } | null;
}): RefundPlanResult => ({
  returnRequestId: request.id,
  status: request.status,
  totalRefundPaise: request.refundAmountPaise,
  gatewayRefund: request.paymentRefund
    ? {
        id: request.paymentRefund.id,
        amountPaise: request.paymentRefund.amountPaise,
        status: request.paymentRefund.status,
        providerRefundId: request.paymentRefund.providerRefundId,
      }
    : null,
  manualRefund: request.manualRefund
    ? {
        id: request.manualRefund.id,
        amountPaise: request.manualRefund.amountPaise,
        status: request.manualRefund.status,
        method: request.manualRefund.method,
        transactionReference: request.manualRefund.transactionReference,
      }
    : null,
});

/**
 * Prepare durable refund legs after an admin has inspected the returned item.
 * This function does not move money. It reserves the exact gateway/manual
 * amounts and moves the return into REFUND_PENDING in one DB transaction.
 */
export const prepareReturnRefund = async (
  returnRequestId: string,
): Promise<RefundPlanResult> => {
  return prisma.$transaction(async (tx) => {
    const initial = await tx.returnRequest.findUnique({
      where: { id: returnRequestId },
      select: { id: true, orderId: true },
    });
    if (!initial) throw notFound("Return request not found");

    // Serialize all refund allocations for an order. This prevents two
    // different return requests from allocating the same deposit/cash pool.
    await tx.$queryRaw`
      SELECT id FROM "Order"
      WHERE id = ${initial.orderId}
      FOR UPDATE
    `;

    const request = await tx.returnRequest.findUnique({
      where: { id: returnRequestId },
      include: {
        order: { include: { payments: true, codCollection: true } },
        paymentRefund: true,
        manualRefund: true,
      },
    });
    if (!request) throw notFound("Return request not found");

    if (request.status === "REFUND_PENDING" || request.status === "COMPLETED") {
      if (!request.paymentRefund && !request.manualRefund && request.refundAmountPaise !== 0) {
        throw badRequest(
          "Return is marked for refund but has no refund records",
        );
      }
      return getPlanResult(request);
    }

    if (request.status !== "INSPECTED") {
      throw badRequest("A return must be inspected before refund preparation");
    }

    assertPaise(request.refundAmountPaise, "Return refund amount");
    if (request.refundAmountPaise === 0) {
      const completed = await tx.returnRequest.update({ where: { id: request.id }, data: { status: "COMPLETED" }, include: { paymentRefund: true, manualRefund: true } });
      return getPlanResult(completed);
    }

    const order = request.order;
    const priorPlannedReturns = await tx.returnRequest.findMany({
      where: {
        orderId: order.id,
        id: { not: request.id },
        status: { in: ["REFUND_PENDING", "COMPLETED"] },
      },
      include: { paymentRefund: true, manualRefund: true },
    });
    const priorWithRefundPlan = priorPlannedReturns.filter(
      (row) => row.paymentRefund !== null || row.manualRefund !== null,
    );
    const priorReturnAmountPaise = priorWithRefundPlan.reduce(
      (sum, row) => sum + row.refundAmountPaise,
      0,
    );
    const priorGatewayAmountPaise = priorWithRefundPlan.reduce(
      (sum, row) => sum + (row.paymentRefund?.amountPaise ?? 0),
      0,
    );
    const priorManualAmountPaise = priorWithRefundPlan.reduce(
      (sum, row) => sum + (row.manualRefund?.amountPaise ?? 0),
      0,
    );

    let sourcePayment: (typeof order.payments)[number] | null = null;
    let gatewayAmountPaise = 0;
    let manualAmountPaise = 0;

    if (order.paymentMode === "PREPAID") {
      const capturedPayments = order.payments.filter(
        (payment) =>
          payment.purpose === "ORDER_PAYMENT" &&
          isVerifiedCapturedPayment(payment),
      );
      if (capturedPayments.length !== 1) {
        throw badRequest(
          "Prepaid refund requires exactly one captured, webhook-verified order payment",
        );
      }
      sourcePayment = capturedPayments[0];
      if (sourcePayment.amountPaise !== order.totalPaise) {
        throw badRequest(
          "Captured prepaid amount does not match the order total",
        );
      }
      gatewayAmountPaise = request.refundAmountPaise;
      manualAmountPaise = 0;

      if (
        priorGatewayAmountPaise + gatewayAmountPaise >
        sourcePayment.amountPaise
      ) {
        throw badRequest(
          "Return refunds would exceed the captured prepaid amount",
        );
      }
    } else if (order.paymentMode === "COD") {
      const deposits = order.payments.filter(
        (payment) =>
          payment.purpose === "COD_DEPOSIT" &&
          isVerifiedCapturedPayment(payment),
      );
      if (deposits.length !== 1) {
        throw badRequest(
          "COD refund requires exactly one captured, webhook-verified deposit payment",
        );
      }
      sourcePayment = deposits[0];
      const collection = order.codCollection;

      if (!collection || collection.amountPaise <= 0) {
        throw badRequest(
          "COD refund cannot be prepared until the COD cash collection is recorded",
        );
      }
      if (
        sourcePayment.amountPaise !== order.codDepositPaise ||
        collection.amountPaise !== order.codBalancePaise
      ) {
        throw badRequest(
          "Recorded COD deposit or collection does not match the order",
        );
      }

      const totalCollectedPaise =
        sourcePayment.amountPaise + collection.amountPaise;
      if (totalCollectedPaise !== order.totalPaise) {
        throw badRequest(
          "Verified COD deposit and recorded cash collection do not equal the order total",
        );
      }
      const cumulativeReturnAmountPaise =
        priorReturnAmountPaise + request.refundAmountPaise;
      const cumulativeGatewayTargetPaise = roundRatio(
        cumulativeReturnAmountPaise,
        sourcePayment.amountPaise,
        totalCollectedPaise,
      );

      gatewayAmountPaise =
        cumulativeGatewayTargetPaise - priorGatewayAmountPaise;
      manualAmountPaise = request.refundAmountPaise - gatewayAmountPaise;

      if (
        gatewayAmountPaise < 0 ||
        manualAmountPaise < 0 ||
        priorGatewayAmountPaise + gatewayAmountPaise >
          sourcePayment.amountPaise ||
        priorManualAmountPaise + manualAmountPaise > collection.amountPaise
      ) {
        throw badRequest(
          "COD refund allocation exceeds the original collected amounts",
        );
      }
    } else {
      throw badRequest("Unsupported order payment mode for returns");
    }

    assertPaise(gatewayAmountPaise, "Gateway refund amount");
    assertPaise(manualAmountPaise, "Manual refund amount");

    let paymentRefund: {
      id: string;
      amountPaise: number;
      status: string;
      providerRefundId: string | null;
    } | null = null;
    let manualRefund: {
      id: string;
      amountPaise: number;
      status: string;
      method: string | null;
      transactionReference: string | null;
    } | null = null;

    if (gatewayAmountPaise > 0) {
      const created = await tx.paymentRefund.create({
        data: {
          paymentId: sourcePayment!.id,
          returnRequestId: request.id,
          provider: sourcePayment!.provider,
          idempotencyKey: `return-gateway-${request.id}`,
          amountPaise: gatewayAmountPaise,
        },
      });
      paymentRefund = {
        id: created.id,
        amountPaise: created.amountPaise,
        status: created.status,
        providerRefundId: created.providerRefundId,
      };
    }

    if (manualAmountPaise > 0) {
      const created = await tx.manualRefund.create({
        data: {
          returnRequestId: request.id,
          amountPaise: manualAmountPaise,
          // The transfer method is intentionally not chosen until the admin
          // actually makes the transfer. Stage 4 records UPI or BANK_TRANSFER.
          method: "PENDING",
          idempotencyKey: `return-manual-${request.id}`,
        },
      });
      manualRefund = {
        id: created.id,
        amountPaise: created.amountPaise,
        status: created.status,
        method: created.method,
        transactionReference: created.transactionReference,
      };
    }

    if (gatewayAmountPaise + manualAmountPaise !== request.refundAmountPaise) {
      throw badRequest(
        "Gateway and manual refund allocations do not equal the return amount",
      );
    }

    const updated = await tx.returnRequest.update({
      where: { id: request.id },
      data: { status: "REFUND_PENDING" },
    });

    return {
      returnRequestId: updated.id,
      status: updated.status,
      totalRefundPaise: updated.refundAmountPaise,
      gatewayRefund: paymentRefund,
      manualRefund,
    };
  }).then(async (result) => {
    if (result.status === "COMPLETED" && result.totalRefundPaise === 0) {
      const row = await prisma.returnRequest.findUniqueOrThrow({ where: { id: returnRequestId }, select: { orderId: true } });
      await markOrderReturnedIfFullyReturned(row.orderId);
    }
    return result;
  });
};

const updatePaymentRefundedTotal = async (paymentId: string) => {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw notFound("Payment record not found");

  const total = await prisma.paymentRefund.aggregate({
    where: { paymentId, status: "PROCESSED" },
    _sum: { amountPaise: true },
  });
  const refundedPaise = total._sum.amountPaise ?? 0;

  if (refundedPaise > payment.amountPaise) {
    logger.error(
      { paymentId, refundedPaise, capturedPaise: payment.amountPaise },
      "Processed refunds exceed the captured payment amount",
    );
    throw badRequest("Processed refunds exceed the captured payment amount");
  }

  if (refundedPaise > 0) {
    await prisma.payment.update({
      where: { id: paymentId },
      data: {
        status:
          refundedPaise >= payment.amountPaise
            ? "REFUNDED"
            : "PARTIALLY_REFUNDED",
      },
    });
  }
};

const updateOrderRefundedTotal = async (orderId: string) => {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw notFound("Order not found");

  const returns = await prisma.returnRequest.findMany({
    where: { orderId, status: { in: ["REFUND_PENDING", "COMPLETED"] } },
    include: { paymentRefund: true, manualRefund: true },
  });

  const refundedPaise = returns.reduce((sum, row) => {
    const gateway =
      row.paymentRefund?.status === "PROCESSED"
        ? row.paymentRefund.amountPaise
        : 0;
    const manual =
      row.manualRefund?.status === "PROCESSED"
        ? row.manualRefund.amountPaise
        : 0;
    return sum + gateway + manual;
  }, 0);

  if (refundedPaise > 0) {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        paymentStatus:
          refundedPaise >= order.totalPaise ? "REFUNDED" : "PARTIALLY_REFUNDED",
      },
    });
  }
};

const markOrderReturnedIfFullyReturned = async (orderId: string) => {
  await prisma.$transaction(async (tx) => {
    // Serialize return completion checks for this order.
    await tx.$queryRaw`
      SELECT id FROM "Order"
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            returnRequests: {
              where: { status: "COMPLETED" },
              select: { quantity: true },
            },
          },
        },
      },
    });

    if (!order || order.status !== "DELIVERED" || order.items.length === 0) {
      return;
    }

    const fullyReturned = order.items.every((item) => {
      const returnedQty = item.returnRequests.reduce(
        (sum, request) => sum + request.quantity,
        0,
      );

      return returnedQty >= item.quantity;
    });

    if (!fullyReturned) return;

    if (!canTransitionOrderStatus(order.status, "RETURNED")) {
      return;
    }

    await tx.order.update({
      where: { id: orderId },
      data: { status: "RETURNED" },
    });

    await tx.orderStatusEvent.create({
      data: {
        orderId,
        fromStatus: "DELIVERED",
        toStatus: "RETURNED",
        note: "All ordered item quantities have been returned and refunds settled",
      },
    });
  });
};

const completeReturnIfSettled = async (returnRequestId: string) => {
  return prisma.$transaction(async (tx) => {
    const request = await tx.returnRequest.findUnique({
      where: { id: returnRequestId },
      include: { paymentRefund: true, manualRefund: true },
    });

    if (!request || request.status === "COMPLETED") {
      return request;
    }

    if (request.status !== "REFUND_PENDING") {
      return request;
    }

    const hasGatewayLeg = request.paymentRefund !== null;
    const hasManualLeg = request.manualRefund !== null;

    if (!hasGatewayLeg && !hasManualLeg) {
      throw badRequest("Cannot complete a return without refund records");
    }

    const gatewaySettled =
      !hasGatewayLeg || request.paymentRefund!.status === "PROCESSED";

    const manualSettled =
      !hasManualLeg || request.manualRefund!.status === "PROCESSED";

    if (!gatewaySettled || !manualSettled) {
      return request;
    }

    const completion = await tx.returnRequest.updateMany({
      where: {
        id: returnRequestId,
        status: "REFUND_PENDING",
      },
      data: { status: "COMPLETED" },
    });

    if (completion.count === 0) {
      return tx.returnRequest.findUnique({
        where: { id: returnRequestId },
      });
    }

    return tx.returnRequest.findUnique({
      where: { id: returnRequestId },
    });
  }).then(async (request) => {
    if (request?.status === "COMPLETED") {
      await markOrderReturnedIfFullyReturned(request.orderId);
    }

    return request;
  });
};

const applyGatewayResult = async (
  refundId: string,
  result: { status: string; providerRefundId?: string },
) => {
  const providerStatus = result.status.toUpperCase();
  let finalStatus: GatewayRefundStatus;

  if (providerStatus === "PROCESSED" && result.providerRefundId) {
    finalStatus = "PROCESSED";
  } else if (providerStatus === "FAILED") {
    finalStatus = "FAILED";
  } else if (result.providerRefundId) {
    finalStatus = "PENDING";
  } else {
    finalStatus = "UNKNOWN";
  }

  const where = {
    id: refundId,
    status: {
      notIn: ["PROCESSED", "FAILED"],
    },
    ...(result.providerRefundId
      ? {
          OR: [
            { providerRefundId: null },
            { providerRefundId: result.providerRefundId },
          ],
        }
      : {}),
  };

  const update = await prisma.paymentRefund.updateMany({
    where,
    data: {
      status: finalStatus,
      providerRefundId: result.providerRefundId ?? undefined,
      processedAt: finalStatus === "PROCESSED" ? new Date() : null,
      errorMessage:
        finalStatus === "UNKNOWN"
          ? "Provider response did not include a refund ID; manual reconciliation required"
          : finalStatus === "FAILED"
            ? "Provider reported refund failure"
            : null,
    },
  });

  const refund = await prisma.paymentRefund.findUnique({
    where: { id: refundId },
    include: { payment: true, returnRequest: true },
  });

  if (!refund) {
    throw notFound("Refund record not found");
  }

  if (
    result.providerRefundId &&
    refund.providerRefundId &&
    refund.providerRefundId !== result.providerRefundId
  ) {
    throw badRequest(
      "Provider refund ID conflicts with the recorded refund ID",
    );
  }

  // Another request may already have finalized this refund.
  // Never allow a stale response to overwrite a terminal state.
  if (update.count === 0) {
    logger.info(
      {
        refundId,
        currentStatus: refund.status,
        attemptedStatus: finalStatus,
      },
      "Refund reconciliation skipped because the refund was already updated",
    );
  }

  // Reconcile dependent totals even when the refund was already
  // PROCESSED. This also makes recovery safe after interrupted updates.
  if (refund.status === "PROCESSED") {
    await updatePaymentRefundedTotal(refund.paymentId);

    if (refund.returnRequestId && refund.returnRequest) {
      await updateOrderRefundedTotal(refund.returnRequest.orderId);
      await completeReturnIfSettled(refund.returnRequestId);
    }
  }

  return {
    status: refund.status,
    providerRefundId: refund.providerRefundId,
  };
};

// Never trust an operator-entered provider refund ID without matching the original payment and amount.
export const verifyProviderRefund = (refund: { payment: { provider: string; providerPaymentId: string | null }; amountPaise: number }, result: RefundLookup, expectedId: string) => {
  if (result.providerRefundId !== expectedId) throw badRequest("Provider refund ID does not match.");
  if (refund.payment.provider === "razorpay" &&
      (!refund.payment.providerPaymentId || result.providerPaymentId !== refund.payment.providerPaymentId || result.amountPaise !== refund.amountPaise || result.currency !== "INR")) {
    throw badRequest("Provider refund belongs to another payment or amount. Nothing was reconciled.");
  }
};
const assertGatewayProvider = (provider: string) => {
  if (provider !== paymentService.providerName()) throw badRequest("The active payment provider does not match the original payment.");
};

/** Submit one previously prepared gateway leg. Safe to call repeatedly. */
export const processReturnGatewayRefund = async (returnRequestId: string) => {
  const refund = await prisma.paymentRefund.findUnique({
    where: { returnRequestId },
    include: { payment: true, returnRequest: true },
  });
  if (!refund) return { status: "NOT_REQUIRED" as const };
  if (refund.status === "PROCESSED") return { status: "PROCESSED" as const };
  assertGatewayProvider(refund.payment.provider);

  if (refund.status === "PENDING" || refund.status === "UNKNOWN") {
    if (!refund.providerRefundId) {
      return {
        status: refund.status,
        action: "MANUAL_RECONCILIATION_REQUIRED" as const,
      };
    }
    return reconcileReturnGatewayRefund(returnRequestId);
  }

  if (refund.status !== "INITIATED") {
    return { status: refund.status };
  }

  if (!isVerifiedCapturedPayment(refund.payment)) {
    throw badRequest(
      "Gateway refund requires a captured, webhook-verified source payment",
    );
  }
  if (
    refund.amountPaise <= 0 ||
    refund.amountPaise > refund.payment.amountPaise
  ) {
    throw badRequest("Invalid gateway refund amount");
  }

  const reserved = await prisma.paymentRefund.aggregate({
    where: {
      paymentId: refund.paymentId,
      id: { not: refund.id },
      status: { in: ACTIVE_GATEWAY_REFUND_STATUSES },
    },
    _sum: { amountPaise: true },
  });
  if (
    (reserved._sum.amountPaise ?? 0) + refund.amountPaise >
    refund.payment.amountPaise
  ) {
    throw badRequest(
      "Gateway refunds would exceed the captured payment amount",
    );
  }

  const claim = await prisma.paymentRefund.updateMany({
    where: { id: refund.id, status: "INITIATED" },
    data: { status: "PROCESSING", errorMessage: null },
  });
  if (claim.count !== 1) {
    const latest = await prisma.paymentRefund.findUnique({
      where: { id: refund.id },
      select: { status: true, providerRefundId: true },
    });
    return { status: latest?.status ?? "UNKNOWN" };
  }

  try {
    const result = await paymentService.refund(
      refund.payment.providerPaymentId!,
      refund.amountPaise,
      refund.idempotencyKey,
    );
    return applyGatewayResult(refund.id, result);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown gateway refund error";
    await prisma.paymentRefund.updateMany({
      where: { id: refund.id, status: "PROCESSING" },
      data: { status: "UNKNOWN", errorMessage: message.slice(0, 1000) },
    });
    logger.error(
      { returnRequestId, paymentRefundId: refund.id, error: message },
      "Return gateway refund outcome is uncertain; automatic resubmission is blocked",
    );
    return {
      status: "UNKNOWN" as const,
      action: "MANUAL_RECONCILIATION_REQUIRED" as const,
    };
  }
};

/**
 * Reconcile a known provider refund ID. If the original request timed out
 * before an ID was saved, this deliberately refuses to submit a second refund.
 */
export const reconcileReturnGatewayRefund = async (returnRequestId: string) => {
  const refund = await prisma.paymentRefund.findUnique({
    where: { returnRequestId },
    include: { returnRequest: true, payment: true },
  });
  if (!refund) return { status: "NOT_REQUIRED" as const };
  if (refund.status === "PROCESSED") return { status: "PROCESSED" as const };
  if (!refund.providerRefundId) {
    return {
      status: refund.status,
      action: "MANUAL_RECONCILIATION_REQUIRED" as const,
    };
  }

  try {
    assertGatewayProvider(refund.payment.provider);
    const result = await paymentService.fetchRefund(refund.providerRefundId);
    verifyProviderRefund(refund, result, refund.providerRefundId);
    return applyGatewayResult(refund.id, result);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown refund lookup error";
    logger.error(
      {
        returnRequestId,
        paymentRefundId: refund.id,
        providerRefundId: refund.providerRefundId,
        error: message,
      },
      "Return gateway refund reconciliation failed",
    );
    return { status: refund.status, action: "RETRY_RECONCILIATION" as const };
  }
};

/**
 * Attach a refund ID found during an operator's Razorpay dashboard review.
 * This is a reconciliation action, not a refund submission. It allows a
 * PROCESSING/UNKNOWN row with no saved provider ID to be looked up safely.
 */
export const attachProviderRefundIdForReconciliation = async (
  returnRequestId: string,
  providerRefundId: string,
) => {
  const normalizedId = providerRefundId.trim();
  if (normalizedId.length < 6 || normalizedId.length > 128) {
    throw badRequest("A valid provider refund ID is required");
  }

  const refund = await prisma.paymentRefund.findUnique({
    where: { returnRequestId },
    include: { payment: true },
  });
  if (!refund) throw notFound("Gateway refund record not found");
  if (refund.status === "PROCESSED") {
    if (refund.providerRefundId === normalizedId)
      return { status: "PROCESSED" as const };
    throw badRequest(
      "A different provider refund ID is already recorded for this refund",
    );
  }
  if (refund.providerRefundId && refund.providerRefundId !== normalizedId) {
    throw badRequest(
      "A different provider refund ID is already recorded for this refund",
    );
  }
  const validProviderId =
    refund.payment.provider === "razorpay"
      ? /^rfnd_[a-zA-Z0-9]+$/.test(normalizedId)
      : refund.payment.provider === "mock"
        ? /^mock_refund_[a-zA-Z0-9_-]+$/.test(normalizedId)
        : normalizedId.length >= 6;
  if (!validProviderId)
    throw badRequest("Provider refund ID format is invalid");
  if (!["UNKNOWN", "PROCESSING", "PENDING"].includes(refund.status)) {
    throw badRequest(
      `Provider refund ID cannot be attached from status ${refund.status}`,
    );
  }

  assertGatewayProvider(refund.payment.provider);
  const existingResult = await paymentService.fetchRefund(normalizedId);
  verifyProviderRefund(refund, existingResult, normalizedId);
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
      select: { providerRefundId: true, status: true },
    });
    if (latest?.providerRefundId !== normalizedId) {
      throw badRequest("Refund reconciliation was updated by another admin");
    }
  }

  return applyGatewayResult(refund.id, existingResult);
};

/** Confirm a manual UPI/bank transfer only after the transfer has actually succeeded. */
export const confirmManualReturnRefund = async (input: {
  returnRequestId: string;
  method: ManualRefundMethod;
  transactionReference: string;
  processedBy: string;
}) => {
  const transactionReference = input.transactionReference.trim();
  if (transactionReference.length < 3 || transactionReference.length > 128) {
    throw badRequest(
      "A valid UPI UTR or bank transaction reference is required",
    );
  }
  if (!input.processedBy.trim()) throw badRequest("The admin user is required");

  const manualRefund = await prisma.manualRefund.findUnique({
    where: { returnRequestId: input.returnRequestId },
    include: { returnRequest: true },
  });
  if (!manualRefund) throw notFound("Manual refund record not found");

  if (manualRefund.status === "PROCESSED") {
    if (
      manualRefund.method === input.method &&
      manualRefund.transactionReference === transactionReference
    ) {
      return { status: "PROCESSED" as const, id: manualRefund.id };
    }
    throw badRequest(
      "Manual refund is already processed with different transfer details",
    );
  }
  if (manualRefund.status !== "INITIATED") {
    throw badRequest(
      `Manual refund cannot be confirmed from status ${manualRefund.status}`,
    );
  }

  const update = await prisma.manualRefund.updateMany({
    where: { id: manualRefund.id, status: "INITIATED" },
    data: {
      method: input.method,
      transactionReference,
      processedBy: input.processedBy,
      processedAt: new Date(),
      status: "PROCESSED",
      failureReason: null,
    },
  });
  if (update.count !== 1) {
    const latest = await prisma.manualRefund.findUnique({
      where: { id: manualRefund.id },
    });
    if (
      latest?.status === "PROCESSED" &&
      latest.method === input.method &&
      latest.transactionReference === transactionReference
    ) {
      return { status: "PROCESSED" as const, id: manualRefund.id };
    }
    throw badRequest(
      "Manual refund was changed by another admin; refresh and try again",
    );
  }

  await updateOrderRefundedTotal(manualRefund.returnRequest.orderId);
  await completeReturnIfSettled(input.returnRequestId);

  return { status: "PROCESSED" as const, id: manualRefund.id };
};
