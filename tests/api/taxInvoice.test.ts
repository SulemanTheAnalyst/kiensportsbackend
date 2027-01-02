import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

// Keep the test seller configuration isolated from the other integration files.
vi.mock("../../src/modules/settings/settings.service", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/modules/settings/settings.service")>();
  return {
    ...actual,
    getSettings: async () => {
      const settings = await actual.getSettings();
      return { ...settings, general: { ...settings.general,
        registeredCompanyName: "CI Example Seller", businessAddress: "Example Road, Bihar",
        taxRegistration: "10ABCDE1234F1Z5",
      } };
    },
  };
});
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run("admin tax invoice issue/reprint (integration)", () => {
  const prisma = new PrismaClient();
  const orderIds: string[] = [];
  const userIds: string[] = [];
  let app: import("express").Express;
  let adminToken: string;
  let customerToken: string;
  const stamp = randomUUID();
  beforeAll(async () => {
    app = (await import("../../src/app")).createApp();
    for (const role of ["ADMIN", "CUSTOMER"] as const) {
      const email = `ci-invoice-${role.toLowerCase()}-${stamp}@example.com`;
      const user = await prisma.user.create({ data: {
        email, passwordHash: await bcrypt.hash("Password1234", 4),
        firstName: "CI", lastName: "Invoice", emailVerifiedAt: new Date(),
        roles: { create: { role: { connect: { name: role } } } },
      } });
      userIds.push(user.id);
      const login = await request(app).post("/api/v1/auth/login").send({ email, password: "Password1234" });
      expect(login.status).toBe(200);
      if (role === "ADMIN") adminToken = login.body.data.accessToken;
      else customerToken = login.body.data.accessToken;
    }
  });
  afterAll(async () => {
    try {
      await prisma.taxInvoice.deleteMany({ where: { orderId: { in: orderIds } } });
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    } finally { await prisma.$disconnect(); }
  });

  const createOrder = async (cod = false) => {
    const order = await prisma.order.create({ data: {
      orderNumber: "CI-INV-" + randomUUID(), email: "ci@example.com",
      status: "CONFIRMED", paymentStatus: cod ? "COD_PENDING" : "PAID", paymentMode: cod ? "COD" : "PREPAID",
      subtotalPaise: 169900, shippingPaise: 0, totalPaise: cod ? 179900 : 169900,
      codChargePaise: cod ? 10000 : 0, codDepositPaise: cod ? 20000 : 0, codBalancePaise: cod ? 159900 : 0,
      shippingAddress: { firstName: "CI", lastName: "Buyer", line1: "Example Street", city: "Patna", state: "Bihar", pincode: "800001" },
      items: { create: { productName: "Example bag", productSlug: "ci-example", sku: "CI-EXAMPLE", colorName: "Blue", quantity: 1, unitPricePaise: 169900, lineTotalPaise: 169900, discountPaise: 0 } },
      payments: { create: { provider: "mock", method: "UPI", purpose: cod ? "COD_DEPOSIT" : "ORDER_PAYMENT", amountPaise: cod ? 20000 : 169900, status: "CAPTURED", webhookVerifiedAt: new Date() } },
    }, include: { items: true } });
    orderIds.push(order.id);
    return order;
  };
  it("requires admin access and issues one permanent invoice under concurrent requests, preserving the exact payment amounts", async () => {
    const order = await createOrder(true);
    const path = "/api/v1/admin/orders/" + order.orderNumber + "/invoice";
    const classification = { hsnCode: "1234", gstRateBps: 1800 };
    const body = { items: [{ itemId: order.items[0].id, ...classification }], codCharge: classification, confirmed: true, firstSequence: 1 };
    expect((await request(app).post(path + "/preview").send(body)).status).toBe(401);
    expect((await request(app).post(path + "/preview").set("Authorization", "Bearer " + customerToken).send(body)).status).toBe(403);
    const preview = await request(app).post(path + "/preview").set("Authorization", "Bearer " + adminToken).send(body);
    expect(preview.status).toBe(200);
    expect(preview.body.data.snapshot.payment).toMatchObject({ onlinePaise: 20000, duePaise: 159900 });
    expect(await prisma.taxInvoice.count({ where: { orderId: order.id } })).toBe(0);
    const payload = { ...body, previewHash: preview.body.data.previewHash };
    const [one, two] = await Promise.all([1,2].map(() => request(app).post(path).set("Authorization", "Bearer " + adminToken).send(payload)));
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(one.body.data.invoiceNumber).toBe(two.body.data.invoiceNumber);
    expect(await prisma.taxInvoice.count({ where: { orderId: order.id } })).toBe(1);
    expect(one.body.data.snapshot.totalPaise).toBe(179900);
    const fresh = await request(app).get("/api/v1/admin/orders/" + order.orderNumber).set("Authorization", "Bearer " + adminToken);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.taxInvoice.snapshot).toEqual(one.body.data.snapshot);

    const prepaid = await createOrder();
    const secondPath = "/api/v1/admin/orders/" + prepaid.orderNumber + "/invoice";
    const secondBody = { items: [{ itemId: prepaid.items[0].id, ...classification }], confirmed: true };
    const secondPreview = await request(app).post(secondPath + "/preview").set("Authorization", "Bearer " + adminToken).send(secondBody);
    expect(secondPreview.status).toBe(200);
    const issued = await request(app).post(secondPath).set("Authorization", "Bearer " + adminToken).send({ ...secondBody, previewHash: secondPreview.body.data.previewHash });
    expect(issued.status).toBe(200);
    expect(issued.body.data.sequence).toBe(one.body.data.sequence + 1);
    expect(issued.body.data.snapshot.payment).toMatchObject({ onlinePaise: 169900, duePaise: 0 });
  });
});
