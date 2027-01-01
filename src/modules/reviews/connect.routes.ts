import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { badRequest, conflict, unauthorized } from "../../lib/errors";
import { validate } from "../../middleware/validate";
import { apiLimiter } from "../../middleware/errorHandler";
import { normalizeIndianMobile } from "../otp/msg91";
import { issueOtpGrant, readOtpGrant, requireOtp, sendOtp, verifyOtp } from "../otp/otp.service";

export const connectRouter = Router();
const proofSchema = z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) });
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const invalidOrder = () => badRequest("We could not verify an eligible delivered order with these details.");
const findOrder = async (where: { id: string } | { orderNumber: string }, phone: string) => {
  const order = await prisma.order.findUnique({
    where,
    include: {
      items: { include: { variant: { include: { product: { select: { id: true, name: true, slug: true, status: true } } } } } },
      user: { select: { id: true, isActive: true, roles: { include: { role: { select: { name: true } } } } } },
    },
  });
  const address = order?.shippingAddress as { phone?: unknown } | null;
  if (!order || order.status !== "DELIVERED" || !["PAID", "PARTIALLY_REFUNDED"].includes(order.paymentStatus) ||
      typeof address?.phone !== "string" || normalizeIndianMobile(address.phone) !== phone ||
      !order.user?.isActive || order.user.roles.some(r => r.role.name === "ADMIN") ||
      !order.user.roles.some(r => r.role.name === "CUSTOMER")) throw invalidOrder();
  return { order, userId: order.user.id };
};

const purchasedProducts = async (order: Awaited<ReturnType<typeof findOrder>>["order"], userId: string) => {
  const products = new Map<string, { id: string; name: string; slug: string }>();
  for (const item of order.items) {
    const p = item.variant?.product;
    if (p?.status === "ACTIVE") products.set(p.id, { id: p.id, name: item.productName, slug: p.slug });
  }
  const reviewed = await prisma.review.findMany({
    where: { userId, productId: { in: [...products.keys()] } }, select: { productId: true },
  });
  const done = new Set(reviewed.map(r => r.productId));
  return [...products.values()].map(p => ({ ...p, reviewed: done.has(p.id) }));
};

connectRouter.post("/start", apiLimiter(60 * 60_000, 12),
  validate({ body: z.object({ phone: z.string().min(10).max(24), orderNumber: z.string().trim().min(6).max(40) }) }),
  async (req, res) => {
    requireOtp();
    const phone = normalizeIndianMobile(req.body.phone);
    if (!phone) throw invalidOrder();
    const { order } = await findOrder({ orderNumber: req.body.orderNumber.trim().toUpperCase() }, phone);
    res.json({ data: await sendOtp("CONNECT", phone, order.id) });
  });

connectRouter.post("/verify", apiLimiter(10 * 60_000, 25),
  validate({ body: proofSchema }), async (req, res) => {
    const proof = await verifyOtp("CONNECT", req.body.challengeId, req.body.code);
    const { order, userId } = await findOrder({ id: proof.context }, proof.subject);
    const products = await purchasedProducts(order, userId);
    const reviewToken = await issueOtpGrant("CONNECT", proof.subject, order.id);
    res.set("Cache-Control", "no-store").json({ data: { reviewToken, orderNumber: order.orderNumber, products } });
  });

connectRouter.post("/reviews", apiLimiter(60 * 60_000, 20),
  validate({ body: z.object({
    reviewToken: tokenSchema, productId: z.string().min(10).max(40),
    rating: z.number().int().min(1).max(5), title: z.string().trim().max(120).optional(),
    body: z.string().trim().min(10).max(2000),
  }) }), async (req, res) => {
    // This scoped proof can never be used as an account access token.
    const grant = await readOtpGrant("CONNECT", req.body.reviewToken);
    const { order, userId } = await findOrder({ id: grant.context }, grant.subject);
    if (!(await purchasedProducts(order, userId)).some(p => p.id === req.body.productId))
      throw unauthorized("You can only review products from this order.");
    try {
      const review = await prisma.review.create({
        data: {
          productId: req.body.productId, userId, rating: req.body.rating,
          title: req.body.title, body: req.body.body,
          isVerifiedPurchase: true, moderationStatus: "PENDING",
        },
      });
      res.status(201).json({ data: { id: review.id, moderationStatus: review.moderationStatus } });
    } catch (err) {
      if ((err as { code?: string })?.code === "P2002")
        throw conflict("ALREADY_REVIEWED", "You have already reviewed this product.");
      throw err;
    }
  });
