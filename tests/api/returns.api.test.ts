import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import * as authService from "../../src/modules/auth/auth.service";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("Customer returns API (integration)", () => {
  let app: Express;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;

  const created = {
    orderIds: [] as string[],
    userIds: [] as string[],
  };

  const uniq = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

  beforeAll(async () => {
    process.env.NODE_ENV = process.env.NODE_ENV || "test";

    const appModule = await import("../../src/app");
    app = appModule.createApp();

    const prismaModule = await import("../../src/lib/prisma");
    prisma = prismaModule.prisma;
  });

  afterAll(async () => {
    for (const orderId of created.orderIds) {
      await prisma.returnRequest.deleteMany({ where: { orderId } });
      await prisma.order
        .delete({ where: { id: orderId } })
        .catch(() => undefined);
    }

    for (const userId of created.userIds) {
      await prisma.user
        .delete({ where: { id: userId } })
        .catch(() => undefined);
    }
  });

  const createCustomer = async () => {
    const stamp = uniq();
    const user = await prisma.user.create({
      data: {
        email: "return-customer-" + stamp + "@example.com",
        passwordHash: "not-used-by-this-test",
        firstName: "Return",
        lastName: "Customer",
        emailVerifiedAt: new Date(),
        roles: {
          create: {
            role: {
              connectOrCreate: {
                where: { name: "CUSTOMER" },
                create: { name: "CUSTOMER" },
              },
            },
          },
        },
      },
    });
    created.userIds.push(user.id);

    const tokens = await authService.issueTokens(user.id, ["CUSTOMER"]);
    return { userId: user.id, token: tokens.accessToken as string };
  };

  const createDeliveredOrder = async (
    userId: string,
    quantity = 3,
  ): Promise<{ orderNumber: string; orderItemId: string }> => {
    const stamp = uniq();
    const order = await prisma.order.create({
      data: {
        orderNumber: "RET-" + stamp,
        userId,
        email: "return-customer-" + stamp + "@example.com",
        status: "DELIVERED",
        statusEvents: { create: { fromStatus: "SHIPPED", toStatus: "DELIVERED" } },
        paymentStatus: "PAID",
        paymentMode: "PREPAID",
        subtotalPaise: 30000,
        discountPaise: 3000,
        shippingPaise: 0,
        taxPaise: 0,
        totalPaise: 27000,
        shippingAddress: {
          firstName: "Return",
          lastName: "Customer",
          line1: "1 Test Street",
          city: "Patna",
          state: "Bihar",
          pincode: "800001",
          phone: "9876543210",
        },
        items: {
          create: {
            productName: "Test Sports Bag",
            productSlug: "test-sports-bag",
            sku: "RET-" + stamp,
            colorName: "Black",
            size: "One Size",
            quantity,
            discountPaise: 3000,
            unitPricePaise: 10000,
            lineTotalPaise: 30000,
          },
        },
      },
      include: { items: true },
    });

    created.orderIds.push(order.id);
    return {
      orderNumber: order.orderNumber,
      orderItemId: order.items[0].id,
    };
  };

  const submitReturn = (
    token: string,
    orderNumber: string,
    orderItemId: string,
    quantity: number,
  ) =>
    request(app)
      .post("/api/v1/returns")
      .set("Authorization", "Bearer " + token)
      .send({
        orderNumber,
        orderItemId,
        reason: "Product is not suitable",
        quantity,
      });

  it("creates sequential partial returns using the discounted item value and blocks over-returning", async () => {
    const customer = await createCustomer();
    const order = await createDeliveredOrder(customer.userId);

    const first = await submitReturn(
      customer.token,
      order.orderNumber,
      order.orderItemId,
      1,
    );
    expect(first.status).toBe(201);
    expect(first.body.data.quantity).toBe(1);
    expect(first.body.data.refundAmountPaise).toBe(9000);

    const second = await submitReturn(
      customer.token,
      order.orderNumber,
      order.orderItemId,
      2,
    );
    expect(second.status).toBe(201);
    expect(second.body.data.quantity).toBe(2);
    expect(second.body.data.refundAmountPaise).toBe(18000);

    const overReturn = await submitReturn(
      customer.token,
      order.orderNumber,
      order.orderItemId,
      1,
    );
    expect(overReturn.status).toBe(400);

    const rows = await prisma.returnRequest.findMany({
      where: { order: { orderNumber: order.orderNumber } },
      orderBy: { createdAt: "asc" },
    });
    expect(
      rows.map((row: { refundAmountPaise: number }) => row.refundAmountPaise),
    ).toEqual([9000, 18000]);
    expect(
      rows.reduce(
        (sum: number, row: { refundAmountPaise: number }) =>
          sum + row.refundAmountPaise,
        0,
      ),
    ).toBe(27000);
  });

  it("rejects a return outside the configured delivery window", async () => {
    const customer = await createCustomer();
    const order = await createDeliveredOrder(customer.userId);
    await prisma.orderStatusEvent.updateMany({
      where: { order: { orderNumber: order.orderNumber }, toStatus: "DELIVERED" },
      data: { createdAt: new Date(Date.now() - 366 * 86400000) },
    });
    const response = await submitReturn(customer.token, order.orderNumber, order.orderItemId, 1);
    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain("return window");
  });

  it("serializes simultaneous return requests so the same units cannot be reserved twice", async () => {
    const customer = await createCustomer();
    const order = await createDeliveredOrder(customer.userId, 3);

    const responses = await Promise.all([
      submitReturn(customer.token, order.orderNumber, order.orderItemId, 2),
      submitReturn(customer.token, order.orderNumber, order.orderItemId, 2),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 400,
    ]);

    const rows = await prisma.returnRequest.findMany({
      where: { order: { orderNumber: order.orderNumber } },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].quantity).toBe(2);
    expect(rows[0].refundAmountPaise).toBe(18000);
  });
});
