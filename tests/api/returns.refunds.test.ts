import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("Return refund processing (integration)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let prepareReturnRefund: (id: string) => Promise<any>;
  let processReturnGatewayRefund: (id: string) => Promise<any>;
  let paymentService: {
    refund: (
      providerPaymentId: string,
      amountPaise: number,
      idempotencyKey: string,
    ) => Promise<{ status: string; providerRefundId?: string }>;
    fetchRefund: (
      providerRefundId: string,
    ) => Promise<{ status: string; providerRefundId: string }>;
  };
  let reconcileReturnGatewayRefund: (id: string) => Promise<any>;
  let attachProviderRefundIdForReconciliation: (
    returnRequestId: string,
    providerRefundId: string,
  ) => Promise<any>;
  let confirmManualReturnRefund: (input: {
    returnRequestId: string;
    method: "UPI" | "BANK_TRANSFER";
    transactionReference: string;
    processedBy: string;
  }) => Promise<any>;

  const createdOrderIds: string[] = [];
  const uniq = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

  beforeAll(async () => {
    const prismaModule = await import("../../src/lib/prisma");
    prisma = prismaModule.prisma;

    const paymentModule =
      await import("../../src/modules/payment/payment.service");
    paymentService = paymentModule.paymentService;
    if (paymentModule.paymentService.providerName() !== "mock") {
      throw new Error(
        "Return refund integration tests require PAYMENT_PROVIDER=mock",
      );
    }

    const refundService =
      await import("../../src/modules/returns/returns.refund.service");
    prepareReturnRefund = refundService.prepareReturnRefund;
    processReturnGatewayRefund = refundService.processReturnGatewayRefund;
    confirmManualReturnRefund = refundService.confirmManualReturnRefund;
    reconcileReturnGatewayRefund = refundService.reconcileReturnGatewayRefund;
    attachProviderRefundIdForReconciliation = refundService.attachProviderRefundIdForReconciliation;
  });

  afterAll(async () => {
    if (createdOrderIds.length) {
      await prisma.manualRefund.deleteMany({
        where: { returnRequest: { orderId: { in: createdOrderIds } } },
      });
      await prisma.paymentRefund.deleteMany({
        where: { payment: { orderId: { in: createdOrderIds } } },
      });
      await prisma.returnRequest.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.codCollection.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.payment.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }
  });

  const createReturnFixture = async (input: {
    mode: "PREPAID" | "COD";
    refundAmountPaise: number;
    verified?: boolean;
  }) => {
    const stamp = uniq();
    const isCod = input.mode === "COD";
    const totalPaise = isCod ? 200000 : 27000;
    const depositPaise = isCod ? 20000 : 0;
    const balancePaise = isCod ? 180000 : 0;

    const order = await prisma.order.create({
      data: {
        orderNumber: "RFD-" + stamp,
        email: "refund-" + stamp + "@example.com",
        status: "DELIVERED",
        paymentStatus: "PAID",
        paymentMode: input.mode,
        subtotalPaise: isCod ? 200000 : 30000,
        discountPaise: isCod ? 0 : 3000,
        shippingPaise: 0,
        taxPaise: 0,
        totalPaise,
        codDepositPaise: depositPaise,
        codBalancePaise: balancePaise,
        shippingAddress: {
          firstName: "Refund",
          lastName: "Test",
          line1: "1 Test Street",
          city: "Patna",
          state: "Bihar",
          pincode: "800001",
          phone: "9876543210",
        },
        items: {
          create: {
            productName: "Refund Test Bag",
            productSlug: "refund-test-bag",
            sku: "RFD-" + stamp,
            colorName: "Black",
            size: "One Size",
            quantity: isCod ? 2 : 3,
            discountPaise: isCod ? 0 : 3000,
            unitPricePaise: isCod ? 100000 : 10000,
            lineTotalPaise: isCod ? 200000 : 30000,
          },
        },
      },
      include: { items: true },
    });
    createdOrderIds.push(order.id);

    await prisma.payment.create({
      data: {
        orderId: order.id,
        provider: "mock",
        providerOrderId: "order_" + stamp,
        providerPaymentId: "pay_" + stamp,
        method: isCod ? "UPI" : "CARD",
        purpose: isCod ? "COD_DEPOSIT" : "ORDER_PAYMENT",
        amountPaise: isCod ? depositPaise : totalPaise,
        status: "CAPTURED",
        webhookVerifiedAt: input.verified === false ? null : new Date(),
      },
    });

    if (isCod) {
      await prisma.codCollection.create({
        data: {
          orderId: order.id,
          amountPaise: balancePaise,
          collectedBy: "test-admin",
          note: "Integration test COD collection",
        },
      });
    }

    const returnRequest = await prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: order.items[0].id,
        reason: "Refund integration test",
        quantity: 1,
        refundAmountPaise: input.refundAmountPaise,
        status: "INSPECTED",
      },
    });

    return { order, returnRequest };
  };

  it("processes a prepaid partial refund through the gateway and is idempotent", async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    const plan = await prepareReturnRefund(returnRequest.id);
    expect(plan.gatewayRefund?.amountPaise).toBe(9000);
    expect(plan.manualRefund).toBeNull();
    expect(plan.status).toBe("REFUND_PENDING");

    const processed = await processReturnGatewayRefund(returnRequest.id);
    expect(processed.status).toBe("PROCESSED");

    const duplicate = await processReturnGatewayRefund(returnRequest.id);
    expect(duplicate.status).toBe("PROCESSED");

    const savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe("COMPLETED");

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.id },
    });
    expect(payment.status).toBe("PARTIALLY_REFUNDED");

    expect(
      await prisma.paymentRefund.count({
        where: { returnRequestId: returnRequest.id },
      }),
    ).toBe(1);
  });

  it("splits COD refund between the verified deposit and recorded cash collection", async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: "COD",
      refundAmountPaise: 100000,
    });

    const plan = await prepareReturnRefund(returnRequest.id);
    expect(plan.gatewayRefund?.amountPaise).toBe(10000);
    expect(plan.manualRefund?.amountPaise).toBe(90000);
    expect(
      plan.gatewayRefund!.amountPaise + plan.manualRefund!.amountPaise,
    ).toBe(100000);

    const gatewayResult = await processReturnGatewayRefund(returnRequest.id);
    expect(gatewayResult.status).toBe("PROCESSED");

    let savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe("REFUND_PENDING");

    const orderWhileRefundPending = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    expect(orderWhileRefundPending.status).toBe("DELIVERED");

    const manualResult = await confirmManualReturnRefund({
      returnRequestId: returnRequest.id,
      method: "UPI",
      transactionReference: "UTR-TEST-12345",
      processedBy: "test-admin-id",
    });
    expect(manualResult.status).toBe("PROCESSED");

    savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe("COMPLETED");

    const manual = await prisma.manualRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });
    expect(manual.status).toBe("PROCESSED");
    expect(manual.method).toBe("UPI");
    expect(manual.transactionReference).toBe("UTR-TEST-12345");
    expect(manual.processedBy).toBe("test-admin-id");

    const updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(updatedOrder.paymentStatus).toBe("PARTIALLY_REFUNDED");
  });

  it("allocates COD rounding cumulatively across multiple small returns", async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: "COD",
      refundAmountPaise: 1,
    });

    const firstPlan = await prepareReturnRefund(returnRequest.id);
    expect(firstPlan.gatewayRefund).toBeNull();
    expect(firstPlan.manualRefund?.amountPaise).toBe(1);

    const secondReturn = await prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: (
          await prisma.orderItem.findFirstOrThrow({
            where: { orderId: order.id },
          })
        ).id,
        reason: "Second rounding allocation test",
        quantity: 1,
        refundAmountPaise: 9,
        status: "INSPECTED",
      },
    });

    const secondPlan = await prepareReturnRefund(secondReturn.id);
    expect(secondPlan.gatewayRefund?.amountPaise).toBe(1);
    expect(secondPlan.manualRefund?.amountPaise).toBe(8);
    expect(
      (firstPlan.manualRefund?.amountPaise ?? 0) +
        (secondPlan.gatewayRefund?.amountPaise ?? 0) +
        (secondPlan.manualRefund?.amountPaise ?? 0),
    ).toBe(10);
  });

  it("refuses gateway refund preparation when the source payment is not webhook-verified", async () => {
    const { returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
      verified: false,
    });

    await expect(prepareReturnRefund(returnRequest.id)).rejects.toThrow(
      "Prepaid refund requires exactly one captured, webhook-verified order payment",
    );

    expect(
      await prisma.paymentRefund.count({
        where: { returnRequestId: returnRequest.id },
      }),
    ).toBe(0);
  });

  it("marks an order RETURNED only after all item quantities are refunded", async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    // First return: 1 of 3 units.
    await prepareReturnRefund(returnRequest.id);
    await processReturnGatewayRefund(returnRequest.id);

    let updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    expect(updatedOrder.status).toBe("DELIVERED");

    // Second return: remaining 2 of 3 units.
    const orderItem = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: order.id },
    });

    const secondReturn = await prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: orderItem.id,
        reason: "Remaining units returned",
        quantity: 2,
        refundAmountPaise: 18000,
        status: "INSPECTED",
      },
    });

    await prepareReturnRefund(secondReturn.id);
    await processReturnGatewayRefund(secondReturn.id);

    updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    expect(updatedOrder.status).toBe("RETURNED");

    const statusEvents = await prisma.orderStatusEvent.findMany({
      where: {
        orderId: order.id,
        toStatus: "RETURNED",
      },
    });

    expect(statusEvents).toHaveLength(1);
  });
  it("does not resubmit a refund after an uncertain gateway outcome", async () => {
    const { returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    await prepareReturnRefund(returnRequest.id);

    const refundMock = vi
      .spyOn(paymentService, "refund")
      .mockRejectedValueOnce(new Error("Gateway request timed out"));

    const firstAttempt = await processReturnGatewayRefund(returnRequest.id);

    expect(firstAttempt.status).toBe("UNKNOWN");
    expect(firstAttempt.action).toBe("MANUAL_RECONCILIATION_REQUIRED");
    expect(refundMock).toHaveBeenCalledTimes(1);

    const savedRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });

    expect(savedRefund.status).toBe("UNKNOWN");
    expect(savedRefund.providerRefundId).toBeNull();

    const secondAttempt = await processReturnGatewayRefund(returnRequest.id);

    expect(secondAttempt.status).toBe("UNKNOWN");
    expect(secondAttempt.action).toBe("MANUAL_RECONCILIATION_REQUIRED");
    expect(refundMock).toHaveBeenCalledTimes(1);

    refundMock.mockRestore();
  });

  it("reconciles an unknown refund after an admin attaches the provider refund ID", async () => {
    const { returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    await prepareReturnRefund(returnRequest.id);

    const refundMock = vi
      .spyOn(paymentService, "refund")
      .mockRejectedValueOnce(new Error("Gateway request timed out"));

    const firstAttempt = await processReturnGatewayRefund(returnRequest.id);

    expect(firstAttempt.status).toBe("UNKNOWN");
    expect(refundMock).toHaveBeenCalledTimes(1);

    const savedRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });

    const providerRefundId = `mock_refund_${savedRefund.idempotencyKey}`;

    const fetchMock = vi
      .spyOn(paymentService, "fetchRefund")
      .mockResolvedValueOnce({
        status: "PROCESSED",
        providerRefundId,
      });

    const reconciliation =
      await attachProviderRefundIdForReconciliation(
        returnRequest.id,
        providerRefundId,
      );

    expect(reconciliation.status).toBe("PROCESSED");
    expect(fetchMock).toHaveBeenCalledWith(providerRefundId);
    expect(refundMock).toHaveBeenCalledTimes(1);

    const finalRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });

    expect(finalRefund.status).toBe("PROCESSED");
    expect(finalRefund.providerRefundId).toBe(providerRefundId);

    const finalReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });

    expect(finalReturn.status).toBe("COMPLETED");

    refundMock.mockRestore();
    fetchMock.mockRestore();
  });

  it("prevents duplicate gateway submissions during concurrent refund processing", async () => {
    const { returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    await prepareReturnRefund(returnRequest.id);

    let resolveGateway!: (value: {
      status: string;
      providerRefundId: string;
    }) => void;

    const gatewayPromise = new Promise<{
      status: string;
      providerRefundId: string;
    }>((resolve) => {
      resolveGateway = resolve;
    });

    const refundMock = vi
      .spyOn(paymentService, "refund")
      .mockReturnValueOnce(gatewayPromise);

    const firstRequest = processReturnGatewayRefund(returnRequest.id);

    await vi.waitFor(() => {
      expect(refundMock).toHaveBeenCalledTimes(1);
    });

    const secondRequest = await processReturnGatewayRefund(returnRequest.id);

    expect(secondRequest.status).toBe("PROCESSING");
    expect(refundMock).toHaveBeenCalledTimes(1);

    resolveGateway({
      status: "PROCESSED",
      providerRefundId: "mock_refund_concurrent_test",
    });

    const firstResult = await firstRequest;

    expect(firstResult.status).toBe("PROCESSED");
    expect(refundMock).toHaveBeenCalledTimes(1);

    const savedRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });

    expect(savedRefund.status).toBe("PROCESSED");

    const savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });

    expect(savedReturn.status).toBe("COMPLETED");

    expect(
      await prisma.paymentRefund.count({
        where: { returnRequestId: returnRequest.id },
      }),
    ).toBe(1);

    refundMock.mockRestore();
  });
  it("does not allow a stale pending response to downgrade a processed refund", async () => {
    const { returnRequest } = await createReturnFixture({
      mode: "PREPAID",
      refundAmountPaise: 9000,
    });

    await prepareReturnRefund(returnRequest.id);

    const savedRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });

    const providerRefundId = "mock_refund_stale_test";

    await prisma.paymentRefund.update({
      where: { id: savedRefund.id },
      data: {
        status: "PENDING",
        providerRefundId,
      },
    });

    let resolveFetch!: (value: {
      status: string;
      providerRefundId: string;
    }) => void;

    const fetchPromise = new Promise<{
      status: string;
      providerRefundId: string;
    }>((resolve) => {
      resolveFetch = resolve;
    });

    const fetchMock = vi
      .spyOn(paymentService, "fetchRefund")
      .mockReturnValueOnce(fetchPromise);

    const reconciliationPromise = reconcileReturnGatewayRefund(
      returnRequest.id,
    );

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Simulate another operation finalizing the refund first.
    await prisma.paymentRefund.update({
      where: { id: savedRefund.id },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
      },
    });

    // The delayed provider response reports an older PENDING status.
    resolveFetch({
      status: "PENDING",
      providerRefundId,
    });

    const reconciliation = await reconciliationPromise;

    expect(reconciliation.status).toBe("PROCESSED");

    const finalRefund = await prisma.paymentRefund.findUniqueOrThrow({
      where: { id: savedRefund.id },
    });

    expect(finalRefund.status).toBe("PROCESSED");
    expect(finalRefund.providerRefundId).toBe(providerRefundId);

    const finalReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });

    expect(finalReturn.status).toBe("COMPLETED");

    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockRestore();
  });
});
