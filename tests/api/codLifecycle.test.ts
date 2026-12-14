import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { createHmac } from "crypto";
import bcrypt from "bcryptjs";
import type { Express } from "express";
import { MockGateway } from "../../src/modules/payment/mock.gateway";

// Integration test: requires a running Postgres and a migrated database.
// Skips automatically when TEST_DATABASE_URL is not configured.
// No Razorpay credentials and no real payments: webhooks are simulated
// by signing the raw body with PAYMENT_WEBHOOK_SECRET.
//
// Lifecycle coverage:
// 1. COD checkout creates a pending order and a refundable deposit.
// 2. COD fulfilment requires verified deposit payment.
// 3. COD collection is recorded separately from the online deposit.
// 4. COD cancellation creates a refundable deposit record.
// 5. Prepaid orders require verified payment before confirmation.
// 6. Failed payments cancel orders and release inventory.
// 7. Expired attempts cannot be resurrected by late payments.
// 8. Cart notifications are deduplicated.

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("COD / prepaid payment lifecycle (integration)", () => {
  let app: Express;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;

  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || "";

  const created: {
    orderIds: string[];
    productIds: string[];
    categoryIds: string[];
    userIds: string[];
  } = {
    orderIds: [],
    productIds: [],
    categoryIds: [],
    userIds: [],
  };

  beforeAll(async () => {
    process.env.NODE_ENV = process.env.NODE_ENV || "test";

    const mod = await import("../../src/app");
    app = mod.createApp();

    const prismaMod = await import("../../src/lib/prisma");
    prisma = prismaMod.prisma;
  });

  afterAll(async () => {
    for (const id of created.orderIds) {
      await prisma.codCollection.deleteMany({
        where: { orderId: id },
      });

      const payments = await prisma.payment.findMany({
        where: { orderId: id },
        select: { id: true },
      });

      const paymentIds = payments.map((payment: { id: string }) => payment.id);

      if (paymentIds.length > 0) {
        await prisma.paymentRefund.deleteMany({
          where: { paymentId: { in: paymentIds } },
        });
      }

      await prisma.order.delete({ where: { id } }).catch(() => undefined);
    }

    for (const id of created.productIds) {
      await prisma.product.delete({ where: { id } }).catch(() => undefined);
    }

    for (const id of created.categoryIds) {
      await prisma.category.delete({ where: { id } }).catch(() => undefined);
    }

    for (const id of created.userIds) {
      await prisma.user.delete({ where: { id } }).catch(() => undefined);
    }
  });

  const uniq = () =>
    Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const createProduct = async (pricePaise: number) => {
    const stamp = uniq();

    const category = await prisma.category.create({
      data: {
        slug: "cat-" + stamp,
        name: "Cat " + stamp,
        world: "sport",
        description: "t",
      },
    });

    created.categoryIds.push(category.id);

    const product = await prisma.product.create({
      data: {
        slug: "prod-" + stamp,
        name: "Prod " + stamp,
        shortDescription: "s",
        description: "d",
        categoryId: category.id,
        pricePaise,
        status: "ACTIVE",
        variants: {
          create: {
            sku: "SKU-" + stamp,
            colorName: "Black",
            colorHex: "#000000",
            size: "M",
          },
        },
      },
    });

    created.productIds.push(product.id);

    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { productId: product.id },
    });

    await prisma.inventory.create({
      data: {
        variantId: variant.id,
        availableQty: 10,
        reservedQty: 0,
        soldQty: 0,
      },
    });

    return { product, variant };
  };

  const registerCustomer = async () => {
    const stamp = uniq();
    const email = "cust-" + stamp + "@example.com";

    const reg = await request(app).post("/api/v1/auth/register").send({
      email,
      password: "Password123",
      firstName: "Cust",
      lastName: "Test",
    });

    expect(reg.status).toBe(201);

    const user = await prisma.user.findUnique({
      where: { email },
    });

    created.userIds.push(user.id);

    return {
      email,
      token: reg.body.data.accessToken as string,
    };
  };

  const adminToken = async () => {
    const stamp = uniq();
    const email = "admin-" + stamp + "@example.com";
    const password = "Password12345";

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await bcrypt.hash(password, 4),
        firstName: "Admin",
        lastName: "Test",
        emailVerifiedAt: new Date(),
        roles: {
          create: {
            role: {
              connect: { name: "ADMIN" },
            },
          },
        },
      },
    });

    created.userIds.push(user.id);

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ email, password });

    expect(login.status).toBe(200);

    return login.body.data.accessToken as string;
  };

  const placeOrder = async (
    variantId: string,
    method: "COD" | "CARD",
    cust: { email: string; token: string },
  ) => {
    const agent = request.agent(app);

    const add = await agent
      .post("/api/v1/cart/items")
      .set("Authorization", "Bearer " + cust.token)
      .send({
        variantId,
        quantity: 1,
      });

    expect(add.status).toBe(201);

    const res = await agent
      .post("/api/v1/orders")
      .set("Authorization", "Bearer " + cust.token)
      .send({
        email: cust.email,
        address: {
          firstName: "Cust",
          lastName: "Test",
          line1: "1 Test St",
          city: "Bengaluru",
          state: "Karnataka",
          pincode: "560001",
          phone: "9876543210",
        },
        paymentMode: method === "COD" ? "COD" : "PREPAID",
        paymentMethod: method === "COD" ? "UPI" : "CARD",
      });

    return { res, agent };
  };

  const webhookBody = (opts: {
    providerPaymentId: string;
    providerOrderId: string;
    amount: number;
    status?: string;
    event?: string;
  }) =>
    JSON.stringify({
      event: opts.event ?? "payment.captured",
      payload: {
        payment: {
          entity: {
            id: opts.providerPaymentId,
            order_id: opts.providerOrderId,
            status: opts.status ?? "captured",
            amount: opts.amount,
            currency: "INR",
          },
        },
      },
    });

  const sign = (body: string) =>
    createHmac("sha256", webhookSecret).update(body).digest("hex");

  const postWebhook = (body: string, signature: string) =>
    request(app)
      .post("/api/v1/payments/webhook/razorpay")
      .set("Content-Type", "application/json")
      .set("x-razorpay-signature", signature)
      .send(body);

  const outboxCount = (type: string, dedupeKey: string) =>
    prisma.notificationOutbox.count({
      where: { type, dedupeKey },
    });

  // ============================================================
  // COD LIFECYCLE
  // ============================================================

  it("creates a valid COD order without any payment-gateway error, never marked PAID", async () => {
    const { variant } = await createProduct(49900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "COD", cust);

    expect(res.status).toBe(201);

    const order = res.body.data.order;

    expect(order.status).toBe("PENDING_PAYMENT");
    expect(order.paymentStatus).toBe("PENDING");

    const row = await prisma.order.findFirstOrThrow({
      where: { orderNumber: order.orderNumber },
      include: {
        payments: true,
        items: true,
      },
    });

    created.orderIds.push(row.id);

    expect(row.paymentMode).toBe("COD");
    expect(row.codChargePaise).toBe(10000);
    expect(row.codDepositPaise).toBe(20000);
    expect(row.shippingPaise).toBe(0);
    expect(row.codBalancePaise).toBe(row.totalPaise - 20000);

    const payment = row.payments.find(
      (p: { purpose: string }) => p.purpose === "COD_DEPOSIT",
    );

    expect(payment).toBeDefined();
    expect(payment.amountPaise).toBe(20000);
    expect(payment.method).toBe("UPI");
    expect(payment.status).toBe("CREATED");
    expect(payment.provider).toBe("mock");

    const inv = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv.availableQty).toBe(9);
    expect(inv.reservedQty).toBe(1);
    expect(inv.soldQty).toBe(0);

    // No order-created notification before deposit verification.
    expect(await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + row.id)).toBe(
      0,
    );
  });

  it("allows COD fulfilment after deposit verification and marks PAID only on cash collection", async () => {
    const { variant } = await createProduct(49900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "COD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const depositPayment = await prisma.payment.findFirstOrThrow({
      where: {
        orderId: orderRow.id,
        purpose: "COD_DEPOSIT",
      },
    });

    const depositBody = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: depositPayment.providerOrderId,
      amount: depositPayment.amountPaise,
    });

    const depositWebhook = await postWebhook(depositBody, sign(depositBody));

    expect(depositWebhook.status).toBe(200);

    const confirmedOrder = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(confirmedOrder.status).toBe("CONFIRMED");
    expect(confirmedOrder.paymentStatus).toBe("COD_PENDING");

    const admin = "Bearer " + (await adminToken());

    // Fulfilment transitions succeed while payment is still COD_PENDING.
    for (const to of ["PROCESSING", "SHIPPED", "DELIVERED"]) {
      const t = await request(app)
        .post("/api/v1/admin/orders/" + orderNumber + "/transition")
        .set("Authorization", admin)
        .send({ toStatus: to });

      expect(t.status).toBe(200);
      expect(t.body.data.status).toBe(to);
    }

    const still = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(still.paymentStatus).toBe("COD_PENDING");

    // Collect the cash: the only path to PAID.
    const collect = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/collect-cod")
      .set("Authorization", admin)
      .send({});

    expect(collect.status).toBe(200);
    expect(collect.body.data.paymentStatus).toBe("PAID");

    const payment = await prisma.payment.findFirstOrThrow({
      where: {
        orderId: orderRow.id,
        purpose: "COD_DEPOSIT",
      },
    });

    expect(payment.status).toBe("CAPTURED");

    const codCollection = await prisma.codCollection.findUnique({
      where: { orderId: orderRow.id },
    });

    expect(codCollection).not.toBeNull();
    expect(codCollection!.amountPaise).toBe(orderRow.codBalancePaise);
    expect(codCollection!.collectedBy).toBeDefined();

    const inv = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv.soldQty).toBe(1);
    expect(inv.reservedQty).toBe(0);
    expect(inv.availableQty).toBe(9);

    expect(
      await outboxCount("COD_COLLECTED", "COD_COLLECTED:" + orderRow.id),
    ).toBe(1);

    // Double collection is refused.
    const again = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/collect-cod")
      .set("Authorization", admin)
      .send({});

    expect(again.status).toBe(400);
  });

  it("creates exactly one ₹200 refund record when a verified COD order is cancelled", async () => {
    const { variant } = await createProduct(49900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "COD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const depositPayment = await prisma.payment.findFirstOrThrow({
      where: {
        orderId: orderRow.id,
        purpose: "COD_DEPOSIT",
      },
    });

    // Simulate successful online deposit payment.
    const depositBody = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: depositPayment.providerOrderId,
      amount: depositPayment.amountPaise,
    });

    const depositWebhook = await postWebhook(depositBody, sign(depositBody));

    expect(depositWebhook.status).toBe(200);

    const admin = "Bearer " + (await adminToken());

    // Cancel the COD order after deposit verification.
    const cancel = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "CANCELLED" });

    expect(cancel.status).toBe(200);

    const cancelledOrder = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(cancelledOrder.status).toBe("CANCELLED");

    const refunds = await prisma.paymentRefund.findMany({
      where: { paymentId: depositPayment.id },
    });

    expect(refunds).toHaveLength(1);
    expect(refunds[0].amountPaise).toBe(20000);
    expect(refunds[0].provider).toBe(depositPayment.provider);
    expect(refunds[0].status).toBe("PROCESSED");
    expect(refunds[0].providerRefundId).toBe(
      "mock_refund_" + refunds[0].idempotencyKey,
    );

    const refundedPayment = await prisma.payment.findUniqueOrThrow({
      where: { id: depositPayment.id },
    });

    expect(refundedPayment.status).toBe("REFUNDED");

    const refundedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: orderRow.id },
    });

    expect(refundedOrder.paymentStatus).toBe("REFUNDED");
    expect(refunds[0].idempotencyKey).toBe(
      "cod-deposit-refund-" + depositPayment.id,
    );

    // Verify reserved inventory was released.
    const inventory = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inventory.availableQty).toBe(10);
    expect(inventory.reservedQty).toBe(0);
    expect(inventory.soldQty).toBe(0);

    // A second cancellation must not create another refund.
    const again = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "CANCELLED" });

    expect(again.status).toBe(400);

    const refundCount = await prisma.paymentRefund.count({
      where: { paymentId: depositPayment.id },
    });

    expect(refundCount).toBe(1);

    // Admin recovery: list COD cancellation refunds.
    const refundList = await request(app)
      .get("/api/v1/admin/cod-cancellation-refunds")
      .set("Authorization", admin);

    expect(refundList.status).toBe(200);

    // Reconciliation of an already processed refund must be idempotent.
    const reconcile = await request(app)
      .post(
        "/api/v1/admin/cod-cancellation-refunds/" +
          refunds[0].id +
          "/reconcile",
      )
      .set("Authorization", admin)
      .send({});

    expect(reconcile.status).toBe(200);
    expect(reconcile.body.data.status).toBe("PROCESSED");

    // Processing an already processed refund must not create another refund.
    const processAgain = await request(app)
      .post(
        "/api/v1/admin/cod-cancellation-refunds/" + refunds[0].id + "/process",
      )
      .set("Authorization", admin)
      .send({});

    expect(processAgain.status).toBe(200);
    expect(processAgain.body.data.status).toBe("PROCESSED");

    // Attaching the same provider refund ID must be idempotent.
    const attachAgain = await request(app)
      .post(
        "/api/v1/admin/cod-cancellation-refunds/" +
          refunds[0].id +
          "/provider-refund-id",
      )
      .set("Authorization", admin)
      .send({
        providerRefundId: refunds[0].providerRefundId,
      });

    expect(attachAgain.status).toBe(200);
    expect(attachAgain.body.data.status).toBe("PROCESSED");

    // All recovery operations must preserve exactly one refund record.
    const finalRefundCount = await prisma.paymentRefund.count({
      where: { paymentId: depositPayment.id },
    });

    expect(finalRefundCount).toBe(1);
  });

  it("protects COD cancellation refund recovery endpoints from unauthenticated access", async () => {
    const list = await request(app).get(
      "/api/v1/admin/cod-cancellation-refunds",
    );

    expect(list.status).toBe(401);
  });

  it("blocks fulfilment of an unpaid prepaid attempt and cancelled orders, with clear reasons", async () => {
    const { variant } = await createProduct(199900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "CARD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const admin = "Bearer " + (await adminToken());

    const t = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "PROCESSING" });

    expect(t.status).toBe(400);
    expect(String(t.body.error.message)).toContain(
      "awaiting online payment verification",
    );

    const cancel = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "CANCELLED" });

    expect(cancel.status).toBe(200);

    const after = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "PROCESSING" });

    expect(after.status).toBe(400);
    expect(String(after.body.error.message)).toContain(
      "no longer be transitioned",
    );
  });

  it("rejects invalid admin order transitions and manual RETURNED status", async () => {
    const { variant } = await createProduct(199900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "COD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;
    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const depositPayment = await prisma.payment.findFirstOrThrow({
      where: {
        orderId: orderRow.id,
        purpose: "COD_DEPOSIT",
      },
    });

    const depositBody = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: depositPayment.providerOrderId,
      amount: depositPayment.amountPaise,
    });

    const webhook = await postWebhook(depositBody, sign(depositBody));
    expect(webhook.status).toBe(200);

    const admin = "Bearer " + (await adminToken());

    // CONFIRMED -> DELIVERED must be rejected.
    const skipProcessing = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "DELIVERED" });

    expect(skipProcessing.status).toBe(400);

    // Admin cannot manually mark an order as RETURNED.
    const manualReturn = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "RETURNED" });

    expect(manualReturn.status).toBe(400);

    // The valid next transition must still work.
    const processing = await request(app)
      .post("/api/v1/admin/orders/" + orderNumber + "/transition")
      .set("Authorization", admin)
      .send({ toStatus: "PROCESSING" });

    expect(processing.status).toBe(200);
    expect(processing.body.data.status).toBe("PROCESSING");
  });

  // ============================================================
  // PREPAID LIFECYCLE
  // ============================================================

  it("keeps a prepaid attempt unconfirmed until a verified webhook; no duplicate effects", async () => {
    const { variant } = await createProduct(199900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "CARD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    expect(orderRow.status).toBe("PENDING_PAYMENT");
    expect(orderRow.paymentStatus).toBe("PENDING");

    expect(
      await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + orderRow.id),
    ).toBe(0);

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: orderRow.id },
    });

    const body = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: payment.providerOrderId,
      amount: payment.amountPaise,
    });

    const ok = await postWebhook(body, sign(body));

    expect(ok.status).toBe(200);

    const confirmed = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(confirmed.status).toBe("CONFIRMED");
    expect(confirmed.paymentStatus).toBe("PAID");

    const inv = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv.soldQty).toBe(1);
    expect(inv.reservedQty).toBe(0);

    expect(
      await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + orderRow.id),
    ).toBe(1);

    expect(
      await outboxCount("PAYMENT_SUCCEEDED", "PAYMENT_SUCCEEDED:" + payment.id),
    ).toBe(1);

    // Duplicate webhook: nothing duplicates.
    await postWebhook(body, sign(body));

    const inv2 = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv2.soldQty).toBe(1);

    expect(
      await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + orderRow.id),
    ).toBe(1);

    expect(
      await outboxCount("PAYMENT_SUCCEEDED", "PAYMENT_SUCCEEDED:" + payment.id),
    ).toBe(1);

    const shipments = await prisma.shipment.count({
      where: { orderId: orderRow.id },
    });

    expect(shipments).toBe(1);
  });

  it("cancels the order and releases inventory on a verified FAILED webhook", async () => {
    const { variant } = await createProduct(89900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "CARD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: orderRow.id },
    });

    const body = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: payment.providerOrderId,
      amount: payment.amountPaise,
      status: "failed",
      event: "payment.failed",
    });

    const ok = await postWebhook(body, sign(body));

    expect(ok.status).toBe(200);

    const order = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(order.status).toBe("CANCELLED");
    expect(order.paymentStatus).toBe("FAILED");

    const inv = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv.availableQty).toBe(10);
    expect(inv.reservedQty).toBe(0);
    expect(inv.soldQty).toBe(0);

    expect(
      await outboxCount("PAYMENT_FAILED", "PAYMENT_FAILED:" + orderRow.id),
    ).toBe(1);

    expect(
      await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + orderRow.id),
    ).toBe(0);
  });

  // ============================================================
  // EXPIRY + LATE PAYMENT
  // ============================================================

  it("expires stale attempts via the admin sweep and never resurrects them on late capture", async () => {
    const { variant } = await createProduct(299900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "CARD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: orderRow.id },
    });

    const admin = "Bearer " + (await adminToken());

    await prisma.order.update({
      where: { id: orderRow.id },
      data: {
        createdAt: new Date(Date.now() - 3 * 60 * 60_000),
      },
    });

    const sweep = await request(app)
      .post("/api/v1/admin/orders/expire-pending")
      .set("Authorization", admin)
      .send({});

    expect(sweep.status).toBe(200);
    expect(sweep.body.data.expired).toBeGreaterThanOrEqual(1);

    const expired = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(expired.status).toBe("CANCELLED");
    expect(expired.paymentStatus).toBe("FAILED");

    const payRow = await prisma.payment.findFirstOrThrow({
      where: { id: payment.id },
    });

    expect(payRow.status).toBe("EXPIRED");

    const inv = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(inv.availableQty).toBe(10);
    expect(inv.reservedQty).toBe(0);

    expect(
      await outboxCount("PAYMENT_EXPIRED", "PAYMENT_EXPIRED:" + orderRow.id),
    ).toBe(1);

    // A late captured webhook must NOT confirm the expired order.
    const body = webhookBody({
      providerPaymentId: "pay_" + uniq(),
      providerOrderId: payment.providerOrderId,
      amount: payment.amountPaise,
    });

    const late = await postWebhook(body, sign(body));

    expect(late.status).toBe(200);

    const after = await prisma.order.findFirstOrThrow({
      where: { id: orderRow.id },
    });

    expect(after.status).toBe("CANCELLED");
    expect(after.paymentStatus).toBe("FAILED");

    const payAfter = await prisma.payment.findFirstOrThrow({
      where: { id: payment.id },
    });

    expect(payAfter.status).toBe("CAPTURED");

    const invAfter = await prisma.inventory.findFirstOrThrow({
      where: { variantId: variant.id },
    });

    expect(invAfter.soldQty).toBe(0);
    expect(invAfter.availableQty).toBe(10);

    expect(
      await outboxCount("PAYMENT_LATE", "PAYMENT_LATE:" + payment.id),
    ).toBe(1);

    expect(
      await outboxCount("ORDER_CREATED", "ORDER_CREATED:" + orderRow.id),
    ).toBe(0);

    // Expiry sweep is idempotent.
    const sweep2 = await request(app)
      .post("/api/v1/admin/orders/expire-pending")
      .set("Authorization", admin)
      .send({});

    expect(sweep2.status).toBe(200);

    expect(
      await outboxCount("PAYMENT_EXPIRED", "PAYMENT_EXPIRED:" + orderRow.id),
    ).toBe(1);
  });

  it("expires a stale attempt lazily on the public status poll", async () => {
    const { variant } = await createProduct(159900);
    const cust = await registerCustomer();

    const { res } = await placeOrder(variant.id, "CARD", cust);

    expect(res.status).toBe(201);

    const orderNumber = res.body.data.order.orderNumber;

    const orderRow = await prisma.order.findFirstOrThrow({
      where: { orderNumber },
    });

    created.orderIds.push(orderRow.id);

    await prisma.order.update({
      where: { id: orderRow.id },
      data: {
        createdAt: new Date(Date.now() - 3 * 60 * 60_000),
      },
    });

    const poll = await request(app).get(
      "/api/v1/orders/" + orderNumber + "/status",
    );

    expect(poll.status).toBe(200);
    expect(poll.body.data.status).toBe("CANCELLED");
    expect(poll.body.data.paymentStatus).toBe("FAILED");
  });

  // ============================================================
  // CART ACTIVITY NOTIFICATIONS
  // ============================================================

  it("records cart activity once per first add, without inventing guest identity", async () => {
    const { product, variant } = await createProduct(14900);

    // Guest: no contact details supplied.
    const guest = request.agent(app);

    const add1 = await guest.post("/api/v1/cart/items").send({
      variantId: variant.id,
      quantity: 1,
    });

    expect(add1.status).toBe(201);

    const cartId = add1.body.data.id as string;

    const rows = await prisma.notificationOutbox.findMany({
      where: {
        type: "CART_ACTIVITY",
        dedupeKey: {
          startsWith: "CART_ACTIVITY:" + cartId + ":" + variant.id + ":",
        },
      },
    });

    expect(rows.length).toBe(1);

    const payload = rows[0].payload;

    expect(payload.customerName).toBeNull();
    expect(payload.customerPhone).toBeNull();
    expect(payload.customerEmail).toBeNull();
    expect(payload.cartOrSessionId).toBe(cartId);
    expect(payload.productName).toBe(product.name);
    expect(payload.quantity).toBe(1);

    // Quantity bump on the same item: no new notification.
    const add2 = await guest.post("/api/v1/cart/items").send({
      variantId: variant.id,
      quantity: 1,
    });

    expect(add2.status).toBe(201);

    const rows2 = await prisma.notificationOutbox.findMany({
      where: {
        type: "CART_ACTIVITY",
        dedupeKey: {
          startsWith: "CART_ACTIVITY:" + cartId + ":" + variant.id + ":",
        },
      },
    });

    expect(rows2.length).toBe(1);

    // Authenticated user: legitimate account contact details are attached.
    const cust = await registerCustomer();
    const authAgent = request.agent(app);

    const add3 = await authAgent
      .post("/api/v1/cart/items")
      .set("Authorization", "Bearer " + cust.token)
      .send({
        variantId: variant.id,
        quantity: 2,
      });

    expect(add3.status).toBe(201);

    const authCartId = add3.body.data.id as string;

    const authRows = await prisma.notificationOutbox.findMany({
      where: {
        type: "CART_ACTIVITY",
        dedupeKey: {
          startsWith: "CART_ACTIVITY:" + authCartId + ":" + variant.id + ":",
        },
      },
    });

    expect(authRows.length).toBe(1);
    expect(authRows[0].payload.customerEmail).toBe(cust.email);
    expect(authRows[0].payload.customerName).toContain("Cust");
  });

  it("recovers a timed-out COD cancellation refund through manual provider refund ID attachment", async () => {
    const refundSpy = vi
      .spyOn(MockGateway.prototype, "refund")
      .mockRejectedValueOnce(new Error("simulated gateway timeout"));

    try {
      const { variant } = await createProduct(49900);
      const cust = await registerCustomer();

      const { res } = await placeOrder(variant.id, "COD", cust);
      expect(res.status).toBe(201);

      const orderNumber = res.body.data.order.orderNumber;

      const orderRow = await prisma.order.findFirstOrThrow({
        where: { orderNumber },
      });

      created.orderIds.push(orderRow.id);

      const depositPayment = await prisma.payment.findFirstOrThrow({
        where: {
          orderId: orderRow.id,
          purpose: "COD_DEPOSIT",
        },
      });

      const depositBody = webhookBody({
        providerPaymentId: "pay_" + uniq(),
        providerOrderId: depositPayment.providerOrderId!,
        amount: depositPayment.amountPaise,
      });

      const depositWebhook = await postWebhook(depositBody, sign(depositBody));

      expect(depositWebhook.status).toBe(200);

      const admin = "Bearer " + (await adminToken());

      const cancel = await request(app)
        .post("/api/v1/admin/orders/" + orderNumber + "/transition")
        .set("Authorization", admin)
        .send({ toStatus: "CANCELLED" });

      expect(cancel.status).toBe(200);

      const refund = await prisma.paymentRefund.findFirstOrThrow({
        where: {
          paymentId: depositPayment.id,
          returnRequestId: null,
        },
      });

      expect(refund.status).toBe("UNKNOWN");
      expect(refund.providerRefundId).toBeNull();

      const providerRefundId = "mock_refund_manual_" + uniq();

      const fetchSpy = vi
        .spyOn(MockGateway.prototype, "fetchRefund")
        .mockResolvedValueOnce({
          status: "PROCESSED",
          providerRefundId,
        });

      const attachResponse = await request(app)
        .post(
          "/api/v1/admin/cod-cancellation-refunds/" +
            refund.id +
            "/provider-refund-id",
        )
        .set("Authorization", admin)
        .send({ providerRefundId });

      expect(attachResponse.status).toBe(200);
      expect(attachResponse.body.data.status).toBe("PROCESSED");

      const updatedRefund = await prisma.paymentRefund.findUniqueOrThrow({
        where: { id: refund.id },
      });

      const updatedPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: depositPayment.id },
      });

      const updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: orderRow.id },
      });

      expect(updatedRefund.status).toBe("PROCESSED");
      expect(updatedRefund.providerRefundId).toBe(providerRefundId);
      expect(updatedPayment.status).toBe("REFUNDED");
      expect(updatedOrder.paymentStatus).toBe("REFUNDED");

      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      refundSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("reconciles a pending COD cancellation refund when the provider later confirms it", async () => {
    const providerRefundId = "mock_refund_pending_" + uniq();

    const refundSpy = vi
      .spyOn(MockGateway.prototype, "refund")
      .mockResolvedValueOnce({
        status: "PENDING",
        providerRefundId,
      });

    try {
      const { variant } = await createProduct(49900);
      const cust = await registerCustomer();

      const { res } = await placeOrder(variant.id, "COD", cust);
      expect(res.status).toBe(201);

      const orderNumber = res.body.data.order.orderNumber;

      const orderRow = await prisma.order.findFirstOrThrow({
        where: { orderNumber },
      });

      created.orderIds.push(orderRow.id);

      const depositPayment = await prisma.payment.findFirstOrThrow({
        where: {
          orderId: orderRow.id,
          purpose: "COD_DEPOSIT",
        },
      });

      const depositBody = webhookBody({
        providerPaymentId: "pay_" + uniq(),
        providerOrderId: depositPayment.providerOrderId!,
        amount: depositPayment.amountPaise,
      });

      const depositWebhook = await postWebhook(depositBody, sign(depositBody));

      expect(depositWebhook.status).toBe(200);

      const admin = "Bearer " + (await adminToken());

      const cancel = await request(app)
        .post("/api/v1/admin/orders/" + orderNumber + "/transition")
        .set("Authorization", admin)
        .send({ toStatus: "CANCELLED" });

      expect(cancel.status).toBe(200);

      const refund = await prisma.paymentRefund.findFirstOrThrow({
        where: {
          paymentId: depositPayment.id,
          returnRequestId: null,
        },
      });

      expect(refund.status).toBe("PENDING");
      expect(refund.providerRefundId).toBe(providerRefundId);

      // A pending refund must not prematurely settle the payment or order.
      const pendingPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: depositPayment.id },
      });

      expect(pendingPayment.status).toBe("CAPTURED");

      const fetchSpy = vi
        .spyOn(MockGateway.prototype, "fetchRefund")
        .mockResolvedValueOnce({
          status: "PROCESSED",
          providerRefundId,
        });

      const reconcile = await request(app)
        .post(
          "/api/v1/admin/cod-cancellation-refunds/" + refund.id + "/reconcile",
        )
        .set("Authorization", admin)
        .send({});

      expect(reconcile.status).toBe(200);
      expect(reconcile.body.data.status).toBe("PROCESSED");

      const updatedRefund = await prisma.paymentRefund.findUniqueOrThrow({
        where: { id: refund.id },
      });

      const updatedPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: depositPayment.id },
      });

      const updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: orderRow.id },
      });

      expect(updatedRefund.status).toBe("PROCESSED");
      expect(updatedRefund.providerRefundId).toBe(providerRefundId);
      expect(updatedPayment.status).toBe("REFUNDED");
      expect(updatedOrder.paymentStatus).toBe("REFUNDED");

      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      refundSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("handles concurrent COD refund reconciliation without duplicate settlement", async () => {
    const providerRefundId = "mock_refund_concurrent_" + uniq();

    const refundSpy = vi
      .spyOn(MockGateway.prototype, "refund")
      .mockResolvedValueOnce({
        status: "PENDING",
        providerRefundId,
      });

    try {
      const { variant } = await createProduct(49900);
      const cust = await registerCustomer();

      const { res } = await placeOrder(variant.id, "COD", cust);
      expect(res.status).toBe(201);

      const orderNumber = res.body.data.order.orderNumber;

      const orderRow = await prisma.order.findFirstOrThrow({
        where: { orderNumber },
      });

      created.orderIds.push(orderRow.id);

      const depositPayment = await prisma.payment.findFirstOrThrow({
        where: {
          orderId: orderRow.id,
          purpose: "COD_DEPOSIT",
        },
      });

      const depositBody = webhookBody({
        providerPaymentId: "pay_" + uniq(),
        providerOrderId: depositPayment.providerOrderId!,
        amount: depositPayment.amountPaise,
      });

      const depositWebhook = await postWebhook(depositBody, sign(depositBody));

      expect(depositWebhook.status).toBe(200);

      const admin = "Bearer " + (await adminToken());

      const cancel = await request(app)
        .post("/api/v1/admin/orders/" + orderNumber + "/transition")
        .set("Authorization", admin)
        .send({ toStatus: "CANCELLED" });

      expect(cancel.status).toBe(200);

      const refund = await prisma.paymentRefund.findFirstOrThrow({
        where: {
          paymentId: depositPayment.id,
          returnRequestId: null,
        },
      });

      expect(refund.status).toBe("PENDING");

      const fetchSpy = vi
        .spyOn(MockGateway.prototype, "fetchRefund")
        .mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));

          return {
            status: "PROCESSED",
            providerRefundId,
          };
        });

      const reconcileUrl =
        "/api/v1/admin/cod-cancellation-refunds/" + refund.id + "/reconcile";

      // Two administrators reconcile the same refund concurrently.
      const [first, second] = await Promise.all([
        request(app).post(reconcileUrl).set("Authorization", admin).send({}),
        request(app).post(reconcileUrl).set("Authorization", admin).send({}),
      ]);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);

      const finalRefund = await prisma.paymentRefund.findUniqueOrThrow({
        where: { id: refund.id },
      });

      const finalPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: depositPayment.id },
      });

      const finalOrder = await prisma.order.findUniqueOrThrow({
        where: { id: orderRow.id },
      });

      expect(finalRefund.status).toBe("PROCESSED");
      expect(finalRefund.providerRefundId).toBe(providerRefundId);
      expect(finalPayment.status).toBe("REFUNDED");
      expect(finalOrder.paymentStatus).toBe("REFUNDED");

      // Reconciliation fetches the same provider refund, not a new refund.
      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const refundCount = await prisma.paymentRefund.count({
        where: {
          paymentId: depositPayment.id,
          returnRequestId: null,
        },
      });

      expect(refundCount).toBe(1);

      // Repeating reconciliation after completion must remain idempotent.
      const repeated = await request(app)
        .post(reconcileUrl)
        .set("Authorization", admin)
        .send({});

      expect(repeated.status).toBe(200);
      expect(
        (
          await prisma.paymentRefund.findUniqueOrThrow({
            where: { id: refund.id },
          })
        ).status,
      ).toBe("PROCESSED");

      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      refundSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
