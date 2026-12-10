import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('Return refund processing (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let prepareReturnRefund: (id: string) => Promise<any>;
  let processReturnGatewayRefund: (id: string) => Promise<any>;
  let confirmManualReturnRefund: (input: {
    returnRequestId: string;
    method: 'UPI' | 'BANK_TRANSFER';
    transactionReference: string;
    processedBy: string;
  }) => Promise<any>;

  const createdOrderIds: string[] = [];
  const uniq = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

  beforeAll(async () => {
    const prismaModule = await import('../../src/lib/prisma');
    prisma = prismaModule.prisma;

    const paymentModule = await import('../../src/modules/payment/payment.service');
    if (paymentModule.paymentService.providerName() !== 'mock') {
      throw new Error('Return refund integration tests require PAYMENT_PROVIDER=mock');
    }

    const refundService = await import('../../src/modules/returns/returns.refund.service');
    prepareReturnRefund = refundService.prepareReturnRefund;
    processReturnGatewayRefund = refundService.processReturnGatewayRefund;
    confirmManualReturnRefund = refundService.confirmManualReturnRefund;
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
    mode: 'PREPAID' | 'COD';
    refundAmountPaise: number;
    verified?: boolean;
  }) => {
    const stamp = uniq();
    const isCod = input.mode === 'COD';
    const totalPaise = isCod ? 200000 : 27000;
    const depositPaise = isCod ? 20000 : 0;
    const balancePaise = isCod ? 180000 : 0;

    const order = await prisma.order.create({
      data: {
        orderNumber: 'RFD-' + stamp,
        email: 'refund-' + stamp + '@example.com',
        status: 'DELIVERED',
        paymentStatus: 'PAID',
        paymentMode: input.mode,
        subtotalPaise: isCod ? 200000 : 30000,
        discountPaise: isCod ? 0 : 3000,
        shippingPaise: 0,
        taxPaise: 0,
        totalPaise,
        codDepositPaise: depositPaise,
        codBalancePaise: balancePaise,
        shippingAddress: {
          firstName: 'Refund',
          lastName: 'Test',
          line1: '1 Test Street',
          city: 'Patna',
          state: 'Bihar',
          pincode: '800001',
          phone: '9876543210',
        },
        items: {
          create: {
            productName: 'Refund Test Bag',
            productSlug: 'refund-test-bag',
            sku: 'RFD-' + stamp,
            colorName: 'Black',
            size: 'One Size',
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
        provider: 'mock',
        providerOrderId: 'order_' + stamp,
        providerPaymentId: 'pay_' + stamp,
        method: isCod ? 'UPI' : 'CARD',
        purpose: isCod ? 'COD_DEPOSIT' : 'ORDER_PAYMENT',
        amountPaise: isCod ? depositPaise : totalPaise,
        status: 'CAPTURED',
        webhookVerifiedAt: input.verified === false ? null : new Date(),
      },
    });

    if (isCod) {
      await prisma.codCollection.create({
        data: {
          orderId: order.id,
          amountPaise: balancePaise,
          collectedBy: 'test-admin',
          note: 'Integration test COD collection',
        },
      });
    }

    const returnRequest = await prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: order.items[0].id,
        reason: 'Refund integration test',
        quantity: 1,
        refundAmountPaise: input.refundAmountPaise,
        status: 'INSPECTED',
      },
    });

    return { order, returnRequest };
  };

  it('processes a prepaid partial refund through the gateway and is idempotent', async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: 'PREPAID',
      refundAmountPaise: 9000,
    });

    const plan = await prepareReturnRefund(returnRequest.id);
    expect(plan.gatewayRefund?.amountPaise).toBe(9000);
    expect(plan.manualRefund).toBeNull();
    expect(plan.status).toBe('REFUND_PENDING');

    const processed = await processReturnGatewayRefund(returnRequest.id);
    expect(processed.status).toBe('PROCESSED');

    const duplicate = await processReturnGatewayRefund(returnRequest.id);
    expect(duplicate.status).toBe('PROCESSED');

    const savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe('COMPLETED');

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.id },
    });
    expect(payment.status).toBe('PARTIALLY_REFUNDED');

    expect(
      await prisma.paymentRefund.count({
        where: { returnRequestId: returnRequest.id },
      }),
    ).toBe(1);
  });

  it('splits COD refund between the verified deposit and recorded cash collection', async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: 'COD',
      refundAmountPaise: 100000,
    });

    const plan = await prepareReturnRefund(returnRequest.id);
    expect(plan.gatewayRefund?.amountPaise).toBe(10000);
    expect(plan.manualRefund?.amountPaise).toBe(90000);
    expect(plan.gatewayRefund!.amountPaise + plan.manualRefund!.amountPaise)
      .toBe(100000);

    const gatewayResult = await processReturnGatewayRefund(returnRequest.id);
    expect(gatewayResult.status).toBe('PROCESSED');

    let savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe('REFUND_PENDING');

    const manualResult = await confirmManualReturnRefund({
      returnRequestId: returnRequest.id,
      method: 'UPI',
      transactionReference: 'UTR-TEST-12345',
      processedBy: 'test-admin-id',
    });
    expect(manualResult.status).toBe('PROCESSED');

    savedReturn = await prisma.returnRequest.findUniqueOrThrow({
      where: { id: returnRequest.id },
    });
    expect(savedReturn.status).toBe('COMPLETED');

    const manual = await prisma.manualRefund.findUniqueOrThrow({
      where: { returnRequestId: returnRequest.id },
    });
    expect(manual.status).toBe('PROCESSED');
    expect(manual.method).toBe('UPI');
    expect(manual.transactionReference).toBe('UTR-TEST-12345');
    expect(manual.processedBy).toBe('test-admin-id');

    const updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(updatedOrder.paymentStatus).toBe('PARTIALLY_REFUNDED');
  });

  it('allocates COD rounding cumulatively across multiple small returns', async () => {
    const { order, returnRequest } = await createReturnFixture({
      mode: 'COD',
      refundAmountPaise: 1,
    });

    const firstPlan = await prepareReturnRefund(returnRequest.id);
    expect(firstPlan.gatewayRefund).toBeNull();
    expect(firstPlan.manualRefund?.amountPaise).toBe(1);

    const secondReturn = await prisma.returnRequest.create({
      data: {
        orderId: order.id,
        orderItemId: (await prisma.orderItem.findFirstOrThrow({
          where: { orderId: order.id },
        })).id,
        reason: 'Second rounding allocation test',
        quantity: 1,
        refundAmountPaise: 9,
        status: 'INSPECTED',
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

  it('refuses gateway refund preparation when the source payment is not webhook-verified', async () => {
    const { returnRequest } = await createReturnFixture({
      mode: 'PREPAID',
      refundAmountPaise: 9000,
      verified: false,
    });

    await expect(prepareReturnRefund(returnRequest.id)).rejects.toThrow(
      'Prepaid refund requires exactly one captured, webhook-verified order payment',
    );

    expect(
      await prisma.paymentRefund.count({
        where: { returnRequestId: returnRequest.id },
      }),
    ).toBe(0);
  });
});
