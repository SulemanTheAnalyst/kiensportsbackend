import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import * as authService from "../../src/modules/auth/auth.service";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("Admin returns workflow (integration)", () => {
  let app: Express;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const created = { orderIds: [] as string[], userIds: [] as string[] };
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

  const createUserAndToken = async (roleName: "CUSTOMER" | "ADMIN") => {
    const stamp = uniq();
    const user = await prisma.user.create({
      data: {
        email: `return-${roleName.toLowerCase()}-${stamp}@example.com`,
        passwordHash: "not-used-by-this-test",
        firstName: "Return",
        lastName: roleName,
        emailVerifiedAt: new Date(),
        roles: {
          create: {
            role: {
              connectOrCreate: {
                where: { name: roleName },
                create: { name: roleName },
              },
            },
          },
        },
      },
    });
    created.userIds.push(user.id);
    const tokens = await authService.issueTokens(user.id, [roleName]);
    return { userId: user.id, token: tokens.accessToken as string };
  };

  const createDeliveredOrder = async (userId: string) => {
    const stamp = uniq();
    const order = await prisma.order.create({
      data: {
        orderNumber: "RETADM-" + stamp,
        userId,
        email: `return-${stamp}@example.com`,
        status: "DELIVERED",
        statusEvents: { create: { fromStatus: "SHIPPED", toStatus: "DELIVERED" } },
        paymentStatus: "PAID",
        paymentMode: "PREPAID",
        subtotalPaise: 10000,
        discountPaise: 0,
        shippingPaise: 0,
        taxPaise: 0,
        totalPaise: 10000,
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
            sku: "RETADM-" + stamp,
            colorName: "Black",
            size: "One Size",
            quantity: 1,
            unitPricePaise: 10000,
            lineTotalPaise: 10000,
          },
        },
      },
      include: { items: true },
    });
    created.orderIds.push(order.id);
    return { orderNumber: order.orderNumber, orderItemId: order.items[0].id };
  };

  const submitReturn = (
    token: string,
    orderNumber: string,
    orderItemId: string,
  ) =>
    request(app)
      .post("/api/v1/returns")
      .set("Authorization", "Bearer " + token)
      .send({
        orderNumber,
        orderItemId,
        reason: "Product is not suitable",
        quantity: 1,
      });

  it("enforces the admin return state machine and blocks direct completion", async () => {
    const customer = await createUserAndToken("CUSTOMER");
    const admin = await createUserAndToken("ADMIN");
    const order = await createDeliveredOrder(customer.userId);
    const createdReturn = await submitReturn(
      customer.token,
      order.orderNumber,
      order.orderItemId,
    );
    expect(createdReturn.status).toBe(201);
    const returnId = createdReturn.body.data.id as string;

    const noAuth = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .send({ status: "APPROVED" });
    expect(noAuth.status).toBe(401);

    const customerAttempt = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + customer.token)
      .send({ status: "APPROVED" });
    expect(customerAttempt.status).toBe(403);

    const directComplete = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "COMPLETED" });
    expect(directComplete.status).toBe(400);

    const approved = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "APPROVED" });
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");

    const received = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "RECEIVED" });
    expect(received.status).toBe(200);
    expect(received.body.data.status).toBe("RECEIVED");

    const inspected = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "INSPECTED" });
    expect(inspected.status).toBe(200);
    expect(inspected.body.data.status).toBe("INSPECTED");

    const stillCannotComplete = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "COMPLETED" });
    expect(stillCannotComplete.status).toBe(400);

    const prepared = await request(app)
      .post(`/api/v1/admin/returns/${returnId}/refund/prepare`)
      .set("Authorization", "Bearer " + admin.token);
    // This fixture intentionally has no captured, webhook-verified payment.
    // Refund preparation must fail closed rather than invent a refund source.
    expect(prepared.status).toBe(400);

    const persisted = await prisma.returnRequest.findUnique({
      where: { id: returnId },
    });
    expect(persisted.status).toBe("INSPECTED");
  });

  it("allows an admin to reject a requested return and prevents later progression", async () => {
    const customer = await createUserAndToken("CUSTOMER");
    const admin = await createUserAndToken("ADMIN");
    const order = await createDeliveredOrder(customer.userId);
    const createdReturn = await submitReturn(
      customer.token,
      order.orderNumber,
      order.orderItemId,
    );
    const returnId = createdReturn.body.data.id as string;

    const rejected = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "REJECTED" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe("REJECTED");

    const cannotReceive = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}`)
      .set("Authorization", "Bearer " + admin.token)
      .send({ status: "RECEIVED" });
    expect(cannotReceive.status).toBe(400);
  });
});
