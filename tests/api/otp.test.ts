import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomInt, randomUUID } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
import { env } from "../../src/config/env";
import { createApp } from "../../src/app";
import { ensureRoles, hashPassword } from "../../src/modules/auth/auth.service";
import { setOtpDeliveryForTests } from "../../src/modules/otp/otp.service";
import { normalizeIndianMobile } from "../../src/modules/otp/msg91";

describe("OTP authentication and Connect (integration)", () => {
  const app = createApp();
  const prefix = "otp-" + randomUUID();
  const codes = new Map<string, string>();
  const subjects = new Set<string>();
  const userIds = new Set<string>();
  const orders = new Set<string>();
  const products = new Set<string>();
  const categories = new Set<string>();
  const oldConfig = { ...env };
  const phone = () => {
    const p = "+91" + String(randomInt(6000000000, 9999999999));
    subjects.add(p); return p;
  };
  const email = (label: string) => {
    const e = prefix + "-" + label + "@example.com";
    subjects.add(e); return e;
  };
  const post = (path: string, body: object, token?: string) => {
    const r = request(app).post("/api/v1" + path);
    if (token) r.set("Authorization", "Bearer " + token);
    return r.send(body);
  };
  const makeUser = async (label: string, role: "CUSTOMER" | "ADMIN", contact?: string) => {
    const user = await prisma.user.create({
      data: { email: email(label), firstName: "Test", lastName: "Customer",
        phone: contact, passwordHash: await hashPassword("TestPassword123"),
        roles: { create: { role: { connect: { name: role } } } } },
    });
    userIds.add(user.id);
    return user;
  };
  beforeAll(async () => {
    env.AUTH_OTP_ENABLED = "true";
    env.OTP_HMAC_SECRET = "test-only-secret-01234567890123456789";
    env.RESEND_API_KEY = "test-only";
    env.MSG91_AUTH_KEY = "test-only";
    env.MSG91_OTP_TEMPLATE_ID = "test-only";
    setOtpDeliveryForTests(async (recipient, code) => { codes.set(recipient, code); return true; });
    await ensureRoles();
  });
  afterAll(async () => {
    setOtpDeliveryForTests(undefined);
    Object.assign(env, oldConfig);
    await prisma.otpChallenge.deleteMany({ where: { subject: { in: [...subjects] } } });
    await prisma.otpGrant.deleteMany({ where: { subject: { in: [...subjects] } } });
    await prisma.order.deleteMany({ where: { id: { in: [...orders] } } });
    await prisma.product.deleteMany({ where: { id: { in: [...products] } } });
    await prisma.category.deleteMany({ where: { id: { in: [...categories] } } });
    await prisma.user.deleteMany({ where: { OR: [{ id: { in: [...userIds] } }, { verifiedPhone: { in: [...subjects].filter(s => s.startsWith("+91")) } }] } });
    await prisma.$disconnect();
  });

  it("normalizes Indian phones without accepting invalid countries or short numbers", () => {
    expect(normalizeIndianMobile("9876543210")).toBe("+919876543210");
    expect(normalizeIndianMobile("919876543210")).toBe("+919876543210");
    expect(normalizeIndianMobile("+91 98765 43210")).toBe("+919876543210");
    expect(normalizeIndianMobile("+1 9876543210")).toBeNull();
    expect(normalizeIndianMobile("12345")).toBeNull();
  });

  it("registers a passwordless customer by name only, never links legacy contact phone, and consumes the grant once", async () => {
    const p = phone();
    const legacy = await makeUser("legacy", "CUSTOMER", p);
    const start = await post("/auth/otp/mobile/start", { phone: p.slice(3) });
    expect(start.status).toBe(200);
    expect(start.body.data).not.toHaveProperty("code");
    const id = start.body.data.challengeId;
    const row = await prisma.otpChallenge.findUniqueOrThrow({ where: { id } });
    expect(row.codeHash).not.toBe(codes.get(p));
    expect((await post("/auth/otp/mobile/start", { phone: p })).status).toBe(429);
    const check = await post("/auth/otp/mobile/verify", { challengeId: id, code: codes.get(p) });
    expect(check.status).toBe(200);
    expect(check.body.data.registrationRequired).toBe(true);
    expect(check.body.data.accessToken).toBeUndefined();
    expect((await post("/auth/otp/mobile/verify", { challengeId: id, code: codes.get(p) })).status).toBe(401);
    const req = { signupToken: check.body.data.signupToken, name: "Verified Mobile" };
    const created = await post("/auth/otp/mobile/register", req);
    expect(created.status).toBe(201);
    userIds.add(created.body.data.user.id);
    expect(created.body.data.user.email).toBeNull();
    expect(created.body.data.user.id).not.toBe(legacy.id);
    expect(created.body.data.user.verifiedPhone).toBe(p);
    expect((await post("/auth/otp/mobile/register", req)).status).toBe(401);
    // Allow controlled resend in this test only, preserving the hourly quota.
    await prisma.otpChallenge.update({ where: { id }, data: { createdAt: new Date(Date.now() - 61000) } });
    const again = await post("/auth/otp/mobile/start", { phone: p });
    const loggedIn = await post("/auth/otp/mobile/verify", { challengeId: again.body.data.challengeId, code: codes.get(p) });
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body.data.user.id).toBe(created.body.data.user.id);
  });

  it("blocks password-only customer login, requires email OTP, but keeps admin password login unchanged", async () => {
    const customer = await makeUser("email-customer", "CUSTOMER");
    const admin = await makeUser("admin", "ADMIN");
    const credentials = { email: customer.email, password: "TestPassword123" };
    expect((await post("/auth/login", credentials)).status).toBe(403);
    expect((await post("/auth/login", { email: admin.email, password: "TestPassword123" })).status).toBe(200);
    const start = await post("/auth/otp/email/login/start", credentials);
    expect(start.status).toBe(200);
    const proof = { challengeId: start.body.data.challengeId, code: codes.get(customer.email!) };
    expect((await post("/auth/otp/mobile/verify", proof)).status).toBe(401);
    const verified = await post("/auth/otp/email/login/verify", proof);
    expect(verified.status).toBe(200);
    expect(verified.body.data.user.emailVerified).toBe(true);
    const p = phone();
    const link = await post("/auth/otp/mobile/link/start", { phone: p }, verified.body.data.accessToken);
    expect(link.status).toBe(200);
    expect((await post("/auth/otp/mobile/link/verify", { challengeId: link.body.data.challengeId, code: codes.get(p) }, verified.body.data.accessToken)).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: customer.id } })).verifiedPhone).toBe(p);
  });

  it("requires OTP before email signup and exhausts attempts on wrong codes", async () => {
    const e = email("new-email");
    expect((await post("/auth/register", { email: e, password: "TestPassword123", firstName: "Test", lastName: "Name" })).status).toBe(403);
    const start = await post("/auth/otp/email/register/start", { email: e });
    expect(start.status).toBe(200);
    const correct = codes.get(e)!;
    const wrong = correct === "111111" ? "222222" : "111111";
    const input = { challengeId: start.body.data.challengeId, password: "TestPassword123", firstName: "Test", lastName: "Name" };
    for (let i = 0; i < 5; i++) expect((await post("/auth/otp/email/register/verify", { ...input, code: wrong })).status).toBe(401);
    expect((await post("/auth/otp/email/register/verify", { ...input, code: correct })).status).toBe(401);
    expect(await prisma.user.findUnique({ where: { email: e } })).toBeNull();
    await prisma.otpChallenge.update({ where: { id: input.challengeId }, data: { createdAt: new Date(Date.now() - 61000) } });
    const second = await post("/auth/otp/email/register/start", { email: e });
    const completed = await post("/auth/otp/email/register/verify", { ...input, challengeId: second.body.data.challengeId, code: codes.get(e) });
    expect(completed.status).toBe(201);
    userIds.add(completed.body.data.user.id);
    expect(completed.body.data.user.emailVerified).toBe(true);
  });

  it("restricts Connect to an eligible order and purchased products without issuing account credentials", async () => {
    const p = phone();
    const user = await makeUser("review", "CUSTOMER");
    const cat = await prisma.category.create({ data: { slug: prefix, name: "OTP Test", world: "sport", description: "Test" } });
    categories.add(cat.id);
    const product = await prisma.product.create({ data: { slug: prefix, name: "Test Product", shortDescription: "Test", description: "Test", categoryId: cat.id, status: "ACTIVE", pricePaise: 10000, materials: [], tags: [], variants: { create: { sku: prefix, colorName: "Black", colorHex: "#000000" } } }, include: { variants: true } });
    products.add(product.id);
    const order = await prisma.order.create({ data: {
      orderNumber: "OTP-" + randomUUID().toUpperCase(), userId: user.id, email: user.email!,
      status: "DELIVERED", paymentStatus: "PAID", subtotalPaise: 10000, shippingPaise: 0, totalPaise: 10000,
      shippingAddress: { phone: p }, items: { create: { variantId: product.variants[0].id,
        productName: product.name, productSlug: product.slug, sku: prefix, colorName: "Black", quantity: 1, unitPricePaise: 10000, lineTotalPaise: 10000 } },
    } });
    orders.add(order.id);
    expect((await post("/connect/start", { phone: phone(), orderNumber: order.orderNumber })).status).toBe(400);
    const start = await post("/connect/start", { phone: p, orderNumber: order.orderNumber });
    expect(start.status).toBe(200);
    const proof = { challengeId: start.body.data.challengeId, code: codes.get(p) };
    expect((await post("/auth/otp/mobile/verify", proof)).status).toBe(401);
    const verified = await post("/connect/verify", proof);
    expect(verified.status).toBe(200);
    expect(verified.body.data.accessToken).toBeUndefined();
    expect(verified.body.data.products.map((x: { id: string }) => x.id)).toEqual([product.id]);
    const review = { reviewToken: verified.body.data.reviewToken, rating: 5, body: "Excellent quality and fit." };
    expect((await post("/connect/reviews", { ...review, productId: "not-a-product-id" })).status).toBe(401);
    expect((await post("/connect/reviews", { ...review, productId: product.id })).status).toBe(201);
    expect((await post("/connect/reviews", { ...review, productId: product.id })).status).toBe(409);
    const stored = await prisma.review.findUniqueOrThrow({ where: { productId_userId: { productId: product.id, userId: user.id } } });
    expect(stored.isVerifiedPurchase).toBe(true);
    expect(stored.moderationStatus).toBe("PENDING");
  });
});
