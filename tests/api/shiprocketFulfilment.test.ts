import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createHmac } from "node:crypto";
import bcrypt from "bcryptjs";

import { env } from "../../src/config/env";

describe("Shiprocket fulfilment preparation", () => {
  let app: any;
  let prisma: any;
  let adminTokenValue: string;
  let cachedCustomer: { email: string; token: string } | undefined;

  const created = {
    orderIds: [] as string[],
    productIds: [] as string[],
    categoryIds: [] as string[],
    userIds: [] as string[],
  };

  const originalConfig = {
    enabled: env.SHIPROCKET_ENABLED,
    pickupLocation: env.SHIPROCKET_PICKUP_LOCATION,
    codAllowed: env.COD_ALLOW_DISPATCH_UNPAID,
  };

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const uniqueEmail = () =>
    `shiprocket-${stamp}-${Math.random().toString(36).slice(2, 8)}@example.com`;

  async function createAdminToken() {
    const email = uniqueEmail();
    const password = "TestPassword123!";

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await bcrypt.hash(password, 4),
        firstName: "Shiprocket",
        lastName: "Admin",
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

    return login.body.data.accessToken;
  }

  async function createProduct(pricePaise = 199900) {
    const productStamp =
      Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    const category = await prisma.category.create({
      data: {
        slug: `cat-${productStamp}`,
        name: `Cat ${productStamp}`,
        world: "sport",
        description: "Test category",
      },
    });

    created.categoryIds.push(category.id);

    const product = await prisma.product.create({
      data: {
        slug: `prod-${productStamp}`,
        name: `Prod ${productStamp}`,
        shortDescription: "Test product",
        description: "Shiprocket fulfilment test product",
        categoryId: category.id,
        pricePaise,
        weightGrams: 500,
        lengthCm: 20,
        widthCm: 13.5,
        heightCm: 20,
        status: "ACTIVE",
        variants: {
          create: {
            sku: `SKU-${productStamp}`,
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

    return variant.id;
  }

  async function registerCustomer() {
    if (cachedCustomer) {
      return cachedCustomer;
    }

    const email = uniqueEmail();

    const reg = await request(app).post("/api/v1/auth/register").send({
      email,
      password: "Password123",
      firstName: "Test",
      lastName: "Customer",
    });

    expect(reg.status).toBe(201);

    const user = await prisma.user.findUnique({ where: { email } });

    expect(user).toBeTruthy();

    created.userIds.push(user.id);

    cachedCustomer = {
      email,
      token: reg.body.data.accessToken,
    };

    return cachedCustomer;
  }

  async function markOnlinePaymentAsCaptured(order: any) {
    const payment = order.payments[0];

    expect(payment).toBeTruthy();

    const payload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: `pay_${payment.id.replace(/[^a-zA-Z0-9]/g, "")}`,
            order_id: payment.providerOrderId,
            amount: payment.amountPaise,
            currency: "INR",
            status: "captured",
          },
        },
      },
    };

    const rawBody = JSON.stringify(payload);
    const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? "";

    const signature = createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");

    const response = await request(app)
      .post("/api/v1/payments/webhook/razorpay")
      .set("Content-Type", "application/json")
      .set("x-razorpay-signature", signature)
      .send(rawBody);

    expect([200, 201]).toContain(response.status);
  }

  async function placeOrder(method: "CARD" | "COD") {
    const customer = await registerCustomer();
    const variantId = await createProduct();

    const agent = request.agent(app);

    const cart = await agent
      .post("/api/v1/cart/items")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        variantId,
        quantity: 1,
      });

    expect(cart.status).toBe(201);

    const checkout = await agent
      .post("/api/v1/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        email: customer.email,
        address: {
          firstName: "Test",
          lastName: "Customer",
          line1: "1 Test Street",
          city: "Patna",
          state: "Bihar",
          pincode: "800006",
          phone: "9876543210",
        },
        paymentMode: method === "COD" ? "COD" : "PREPAID",
        paymentMethod: method === "COD" ? "UPI" : "CARD",
      });

    expect(checkout.status).toBe(201);

    const orderNumber = checkout.body.data.order.orderNumber;

    const order = await prisma.order.findUnique({
      where: { orderNumber },
      include: { payments: true },
    });

    expect(order).toBeTruthy();

    created.orderIds.push(order.id);

    if (method === "COD") {
      await markOnlinePaymentAsCaptured(order);
    }

    return { order, orderNumber };
  }

  async function getShipment(orderId: string) {
    return prisma.shipment.findFirstOrThrow({
      where: { orderId },
    });
  }

  async function prepare(orderNumber: string) {
    return request(app)
      .post(`/api/v1/admin/shipping/orders/${orderNumber}/shiprocket/prepare`)
      .set("Authorization", `Bearer ${adminTokenValue}`);
  }

  beforeAll(async () => {
    const prismaModule = await import("../../src/lib/prisma");
    const appModule = await import("../../src/app");

    prisma = prismaModule.prisma;
    app = appModule.createApp();

    env.SHIPROCKET_ENABLED = "true";
    env.SHIPROCKET_PICKUP_LOCATION = "Test Warehouse";
    env.COD_ALLOW_DISPATCH_UNPAID = "true";

    adminTokenValue = await createAdminToken();
  });

  afterAll(async () => {
    vi.restoreAllMocks();

    env.SHIPROCKET_ENABLED = originalConfig.enabled;
    env.SHIPROCKET_PICKUP_LOCATION = originalConfig.pickupLocation;
    env.COD_ALLOW_DISPATCH_UNPAID = originalConfig.codAllowed;

    if (created.orderIds.length) {
      await prisma.order.deleteMany({
        where: { id: { in: created.orderIds } },
      });
    }

    if (created.productIds.length) {
      await prisma.product.deleteMany({
        where: { id: { in: created.productIds } },
      });
    }

    if (created.categoryIds.length) {
      await prisma.category.deleteMany({
        where: { id: { in: created.categoryIds } },
      });
    }

    if (created.userIds.length) {
      await prisma.user.deleteMany({
        where: { id: { in: created.userIds } },
      });
    }

    await prisma.$disconnect();
  });

  it("rejects preparation when Shiprocket is disabled", async () => {
    const { orderNumber } = await placeOrder("COD");

    env.SHIPROCKET_ENABLED = "false";

    try {
      const response = await prepare(orderNumber);

      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe("SHIPROCKET_DISABLED");
    } finally {
      env.SHIPROCKET_ENABLED = "true";
    }
  });

  it("rejects preparation when Shiprocket pickup location is blank", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const originalPickupLocation = env.SHIPROCKET_PICKUP_LOCATION;

    try {
      env.SHIPROCKET_PICKUP_LOCATION = "";

      const response = await prepare(orderNumber);

      expect(response.status).toBe(400);
      expect(response.body.error.message).toContain(
        "SHIPROCKET_PICKUP_LOCATION",
      );

      const shipments = await prisma.shipment.findMany({
        where: { orderId: order.id },
      });

      expect(shipments).toHaveLength(1);
      expect(shipments[0].provider).toBeNull();
    } finally {
      env.SHIPROCKET_PICKUP_LOCATION = originalPickupLocation;
    }
  });

  it("prepares a paid prepaid order without creating a duplicate shipment", async () => {
    const { order, orderNumber } = await placeOrder("CARD");

    await markOnlinePaymentAsCaptured(order);

    const response = await prepare(orderNumber);

    expect(response.status).toBe(200);
    expect(response.body.data.shipment?.provider).toBe("SHIPROCKET");

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].provider).toBe("SHIPROCKET");
  });

  it("creates a prepaid shipment and performs explicit AWB and pickup with mocked Shiprocket responses", async () => {
    const { order, orderNumber } = await placeOrder("CARD");
    await markOnlinePaymentAsCaptured(order);
    const prepared = await prepare(orderNumber);
    expect(prepared.status).toBe(200);
    const id = prepared.body.data.shipment.id;
    const packed = await request(app).patch(`/api/v1/admin/shipments/${id}/package`).set("Authorization", `Bearer ${adminTokenValue}`).send({ packagingWeightGrams: 100, lengthCm: 25, widthCm: 20, heightCm: 15 });
    expect(packed.status).toBe(200);
    const client = await import("../../src/modules/shipping/shiprocket.client");
    const create = vi.spyOn(client, "createShiprocketOrder").mockResolvedValue({ order_id: 100123, shipment_id: 200123, status: "NEW" });
    const quote = vi.spyOn(client, "checkShiprocketServiceability").mockResolvedValue({ data: { available_courier_companies: [{ courier_company_id: 12, courier_name: "Mock Courier", rate: 55.5 }] } });
    const operation = vi.spyOn(client, "shiprocketRequest");
    try {
      const created = await request(app).post(`/api/v1/admin/shipping/orders/${orderNumber}/shiprocket/create`).set("Authorization", `Bearer ${adminTokenValue}`);
      expect(created.status).toBe(201);
      expect(create).toHaveBeenCalledTimes(1);
      const payload = create.mock.calls[0][0];
      expect(payload.sub_total).toBe(1999);
      const action = (body: object) => request(app).post(`/api/v1/admin/shipments/${id}/shiprocket/action`).set("Authorization", `Bearer ${adminTokenValue}`).send(body);
      operation.mockResolvedValueOnce({ awb_assign_status: 1, response: { data: { awb_code: "MOCKAWB", shipment_id: 200123, courier_company_id: 12, courier_name: "Mock Courier" } } });
      const awb = await action({ action: "AWB", courierId: 12 });
      expect(awb.status).toBe(200);
      expect(awb.body.data.shiprocketAwbCode).toBe("MOCKAWB");
      expect((await action({ action: "AWB", courierId: 12 })).status).toBe(400);
      operation.mockResolvedValueOnce({ pickup_status: 1, response: { pickup_token_number: "TEST-PICKUP" } });
      expect((await action({ action: "PICKUP" })).status).toBe(200);
      operation.mockRejectedValueOnce(new Error("provider timeout"));
      expect((await action({ action: "LABEL" })).status).toBe(409);
      expect((await action({ action: "LABEL" })).status).toBe(409);
      expect((await getShipment(order.id)).shiprocketActionStatus).toBe("UNKNOWN");
      expect(operation).toHaveBeenCalledTimes(3);
    } finally { create.mockRestore(); quote.mockRestore(); operation.mockRestore(); }
  });

  it("rejects a PAID order without a verified captured prepaid payment", async () => {
    const { order, orderNumber } = await placeOrder("CARD");

    await prisma.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: "PAID",
        status: "CONFIRMED",
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain(
      "Prepaid shipment preparation requires a verified PAID order.",
    );

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(0);
  });

  it("rejects a prepaid order that has not been paid", async () => {
    const { order, orderNumber } = await placeOrder("CARD");

    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: "CONFIRMED",
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(400);
    expect(response.body.shipment).toBeUndefined();

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(0);
  });

  it("prepares an eligible COD order without changing its COD payment status", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const response = await prepare(orderNumber);

    expect(response.status).toBe(200);
    expect(response.body.data.shipment?.provider).toBe("SHIPROCKET");

    const updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    expect(updatedOrder.paymentStatus).toBe("COD_PENDING");
  });

  it("rejects COD dispatch when the unpaid COD policy is disabled", async () => {
    const { orderNumber } = await placeOrder("COD");

    env.COD_ALLOW_DISPATCH_UNPAID = "false";

    try {
      const response = await prepare(orderNumber);

      expect(response.status).toBe(400);
    } finally {
      env.COD_ALLOW_DISPATCH_UNPAID = "true";
    }
  });

  it("rejects an invalid shipping address", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    await prisma.order.update({
      where: { id: order.id },
      data: {
        shippingAddress: {
          firstName: "Test",
          lastName: "Customer",
          line1: "1 Test Street",
          city: "Patna",
          state: "Bihar",
          pincode: "123",
          phone: "9876543210",
        },
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(400);
  });

  it("rejects an order that is not eligible for fulfilment", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: "CANCELLED",
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain(
      "Only CONFIRMED or PROCESSING orders can be prepared",
    );

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
  });

  it("rejects an invalid Indian mobile number", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    await prisma.order.update({
      where: { id: order.id },
      data: {
        shippingAddress: {
          firstName: "Test",
          lastName: "Customer",
          line1: "1 Test Street",
          city: "Patna",
          state: "Bihar",
          pincode: "800006",
          phone: "+441234567890",
        },
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain(
      "invalid Indian contact phone number",
    );

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
  });

  it("reuses an existing Shiprocket shipment", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const existingShipment = await getShipment(order.id);

    const existing = await prisma.shipment.update({
      where: { id: existingShipment.id },
      data: {
        provider: "SHIPROCKET",
        shiprocketOrderId: `existing-${stamp}`,
        productWeightGrams: 500,
        packagingWeightGrams: 150,
        weightGrams: 650,
        lengthCm: 22,
        widthCm: 15,
        heightCm: 22,
        packageVerifiedAt: new Date(),
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(200);
    expect(response.body.data.reused).toBe(true);

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].id).toBe(existing.id);
  });

  it("does not take over a shipment already assigned to a manual carrier", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const shipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        carrier: "Manual Carrier",
        trackingNumber: `MANUAL-${stamp}`,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].provider).not.toBe("SHIPROCKET");
  });

  it("rejects Shiprocket metadata without a provider assignment", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const shipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        shiprocketOrderId: `orphan-${stamp}`,
        provider: null,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_ALREADY_ASSIGNED");

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].provider).toBeNull();
    expect(shipments[0].shiprocketOrderId).toBe(`orphan-${stamp}`);
  });

  it("does not create duplicate shipments when two preparation requests arrive together", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const [first, second] = await Promise.all([
      prepare(orderNumber),
      prepare(orderNumber),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 200]);

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].provider).toBe("SHIPROCKET");
  });

  it("does not make an external network request during local preparation", async () => {
    const { orderNumber } = await placeOrder("COD");

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const response = await prepare(orderNumber);

      expect(response.status).toBe(200);

      const shiprocketCalls = fetchSpy.mock.calls.filter(([url]) =>
        String(url).startsWith("https://apiv2.shiprocket.in/v1/external"),
      );

      expect(shiprocketCalls).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects an existing Shiprocket shipment alongside a manual carrier assignment", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const defaultShipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: defaultShipment.id },
      data: {
        provider: "SHIPROCKET",
        shiprocketOrderId: `sr-${stamp}`,
      },
    });

    await prisma.shipment.create({
      data: {
        orderId: order.id,
        carrier: "Delhivery",
        trackingNumber: `DEL-${stamp}`,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_ALREADY_ASSIGNED");
  });

  it("rejects an existing Shiprocket shipment alongside another provider", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const defaultShipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: defaultShipment.id },
      data: {
        provider: "SHIPROCKET",
        shiprocketOrderId: `sr-${stamp}`,
      },
    });

    await prisma.shipment.create({
      data: {
        orderId: order.id,
        provider: "DELHIVERY",
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
  });

  it("rejects multiple existing Shiprocket shipments", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const defaultShipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: defaultShipment.id },
      data: {
        provider: "SHIPROCKET",
        shiprocketOrderId: `sr-a-${stamp}`,
      },
    });

    await prisma.shipment.create({
      data: {
        orderId: order.id,
        provider: "SHIPROCKET",
        shiprocketOrderId: `sr-b-${stamp}`,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_STATE_AMBIGUOUS");
  });

  it("rejects multiple untouched shipment records", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    await prisma.shipment.create({
      data: {
        orderId: order.id,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_STATE_AMBIGUOUS");
  });

  it("rejects manual updates to Shiprocket-managed shipments", async () => {
    const { order } = await placeOrder("COD");

    const defaultShipment = await getShipment(order.id);

    const shipment = await prisma.shipment.update({
      where: { id: defaultShipment.id },
      data: {
        provider: "SHIPROCKET",
        carrier: "Shiprocket",
        trackingNumber: `SR-${stamp}`,
        status: "PENDING",
      },
    });

    const orderBeforeUpdate = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    const response = await request(app)
      .patch(`/api/v1/admin/shipments/${shipment.id}`)
      .set("Authorization", `Bearer ${adminTokenValue}`)
      .send({
        carrier: "Delhivery",
        trackingNumber: `DEL-${stamp}`,
        status: "IN_TRANSIT",
      });

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_PROVIDER_MANAGED");

    const updatedShipment = await prisma.shipment.findUniqueOrThrow({
      where: { id: shipment.id },
    });

    const updatedOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });

    expect(updatedShipment.provider).toBe("SHIPROCKET");
    expect(updatedShipment.carrier).toBe("Shiprocket");
    expect(updatedShipment.trackingNumber).toBe(`SR-${stamp}`);
    expect(updatedShipment.status).toBe("PENDING");
    expect(updatedOrder.status).toBe(orderBeforeUpdate.status);
  });

  it("allows manual updates to shipments without a provider", async () => {
    const { order } = await placeOrder("COD");

    const defaultShipment = await getShipment(order.id);

    const shipment = await prisma.shipment.update({
      where: { id: defaultShipment.id },
      data: {
        status: "PENDING",
      },
    });

    const response = await request(app)
      .patch(`/api/v1/admin/shipments/${shipment.id}`)
      .set("Authorization", `Bearer ${adminTokenValue}`)
      .send({
        carrier: "Delhivery",
        trackingNumber: `DEL-${stamp}`,
        status: "EXCEPTION",
      });

    expect(response.status).toBe(200);

    const updatedShipment = await prisma.shipment.findUniqueOrThrow({
      where: { id: shipment.id },
    });

    expect(updatedShipment.provider).toBeNull();
    expect(updatedShipment.carrier).toBe("Delhivery");
    expect(updatedShipment.trackingNumber).toBe(`DEL-${stamp}`);
    expect(updatedShipment.status).toBe("EXCEPTION");
  });

    it("transitions an order from PROCESSING to SHIPPED and then DELIVERED", async () => {
      const { order } = await placeOrder("COD");

      await prisma.order.update({
        where: { id: order.id },
        data: { status: "PROCESSING" },
      });

      const shipment = await getShipment(order.id);

      const shippedResponse = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "IN_TRANSIT" });

      expect(shippedResponse.status).toBe(200);

      let updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });

      expect(updatedOrder.status).toBe("SHIPPED");

      const deliveredResponse = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "DELIVERED" });

      expect(deliveredResponse.status).toBe(200);

      updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });

      expect(updatedOrder.status).toBe("DELIVERED");

      const events = await prisma.orderStatusEvent.findMany({
        where: {
          orderId: order.id,
          toStatus: {
            in: ["SHIPPED", "DELIVERED"],
          },
        },
        orderBy: { createdAt: "asc" },
      });

      expect(
        events.map((event: any) => event.toStatus),
      ).toEqual(["SHIPPED", "DELIVERED"]);
    });

    it("rejects direct delivery when the order has not reached SHIPPED", async () => {
      const { order } = await placeOrder("COD");

      await prisma.order.update({
        where: { id: order.id },
        data: { status: "PROCESSING" },
      });

      const shipment = await getShipment(order.id);

      const response = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "DELIVERED" });

      expect(response.status).toBe(409);

      const updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });

      const updatedShipment = await prisma.shipment.findUniqueOrThrow({
        where: { id: shipment.id },
      });

      expect(updatedOrder.status).toBe("PROCESSING");
      expect(updatedShipment.status).toBe("PENDING");

      const events = await prisma.orderStatusEvent.findMany({
        where: {
          orderId: order.id,
          toStatus: {
            in: ["SHIPPED", "DELIVERED"],
          },
        },
      });

        expect(events).toHaveLength(0);
      });

    it("does not create duplicate order events for repeated shipment updates", async () => {
      const { order } = await placeOrder("COD");

      await prisma.order.update({
        where: { id: order.id },
        data: { status: "PROCESSING" },
      });

      const shipment = await getShipment(order.id);

      for (const status of ["IN_TRANSIT", "OUT_FOR_DELIVERY"]) {
        const response = await request(app)
          .patch(`/api/v1/admin/shipments/${shipment.id}`)
          .set("Authorization", `Bearer ${adminTokenValue}`)
          .send({ status });

        expect(response.status).toBe(200);
      }

      const events = await prisma.orderStatusEvent.findMany({
        where: {
          orderId: order.id,
          toStatus: "SHIPPED",
        },
      });

      expect(events).toHaveLength(1);

      const delivered = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "DELIVERED" });

      expect(delivered.status).toBe(200);

      const repeatedDelivery = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "DELIVERED" });

      expect(repeatedDelivery.status).toBe(200);

      const allEvents = await prisma.orderStatusEvent.findMany({
        where: { orderId: order.id },
      });

      expect(
        allEvents.filter((event: any) => event.toStatus === "SHIPPED"),
      ).toHaveLength(1);

      expect(
        allEvents.filter((event: any) => event.toStatus === "DELIVERED"),
      ).toHaveLength(1);
    });

    it("does not allow a cancelled order to become SHIPPED", async () => {
      const { order } = await placeOrder("COD");

      await prisma.order.update({
        where: { id: order.id },
        data: { status: "CANCELLED" },
      });

      const shipment = await getShipment(order.id);

      const response = await request(app)
        .patch(`/api/v1/admin/shipments/${shipment.id}`)
        .set("Authorization", `Bearer ${adminTokenValue}`)
        .send({ status: "IN_TRANSIT" });

      expect(response.status).toBe(409);

      const updatedOrder = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });

      const updatedShipment = await prisma.shipment.findUniqueOrThrow({
        where: { id: shipment.id },
      });

      expect(updatedOrder.status).toBe("CANCELLED");
      expect(updatedShipment.status).toBe("PENDING");
    });

  it("requires admin authentication for manual shipment updates", async () => {
    const { order } = await placeOrder("COD");

    const shipment = await getShipment(order.id);

    const response = await request(app)
      .patch(`/api/v1/admin/shipments/${shipment.id}`)
      .send({
        carrier: "Delhivery",
        trackingNumber: `DEL-${stamp}`,
      });

    expect(response.status).toBe(401);
  });

  it("rejects an existing non-pending shipment in an ambiguous state", async () => {
    const { order, orderNumber } = await placeOrder("COD");

    const shipment = await getShipment(order.id);

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        status: "IN_TRANSIT",
        carrier: null,
        trackingNumber: null,
        provider: null,
      },
    });

    const response = await prepare(orderNumber);

    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("SHIPMENT_STATE_AMBIGUOUS");

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
    });

    expect(shipments).toHaveLength(1);
    expect(shipments[0].status).toBe("IN_TRANSIT");
    expect(shipments[0].provider).toBeNull();
  });
});
