import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { getSettings } from "../settings/settings.service";
import { badRequest, notFound } from "../../lib/errors";
import { validate } from "../../middleware/validate";
import { requireAuth, requireRole } from "../../middleware/auth";
import { notifyRefundCompleted } from "../email/order.emails";
import {
  calculateReturnRefundPaise,
  getReservedReturnQuantity,
  QUANTITY_RESERVING_RETURN_STATUSES,
} from "./returns.calculations";
import {
  attachProviderRefundIdForReconciliation,
  confirmManualReturnRefund,
  prepareReturnRefund,
  processReturnGatewayRefund,
  reconcileReturnGatewayRefund,
} from "./returns.refund.service";

const returnStatuses = [
  "REQUESTED",
  "APPROVED",
  "RECEIVED",
  "INSPECTED",
  "REFUND_PENDING",
  "REJECTED",
  "COMPLETED",
] as const;

const returnStatusSchema = z.enum(returnStatuses);
const returnIdParams = z.object({ id: z.string().min(10).max(40) });

const notifyCustomerIfRefundCompleted = async (returnRequestId: string) => {
  const request = await prisma.returnRequest.findUnique({
    where: { id: returnRequestId },
    select: { status: true },
  });

  // The email helper is idempotent. Never notify before all refund legs settle.
  if (request?.status === "COMPLETED") {
    notifyRefundCompleted(returnRequestId);
  }
};

// Customer return requests reserve quantities while they are active.
export const returnsRouter = Router();

returnsRouter.post(
  "/",
  requireAuth,
  validate({
    body: z.object({
      orderNumber: z.string().min(6).max(40),
      orderItemId: z.string().min(10).max(40),
      reason: z.string().trim().min(5).max(1000),
      quantity: z.number().int().positive().safe().default(1),
    }),
  }),
  async (req, res) => {
    const { orderNumber, orderItemId, reason, quantity } = req.body;
    const userId = req.user!.sub;
    const { shippingReturns } = await getSettings();

    const created = await prisma.$transaction(async (tx) => {
      const orderRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Order"
        WHERE "orderNumber" = ${orderNumber}
        FOR UPDATE
      `;
      if (orderRows.length === 0) throw notFound("Order not found");

      const order = await tx.order.findUnique({
        where: { id: orderRows[0].id },
        include: {
          items: true,
          returnRequests: {
            select: { orderItemId: true, quantity: true, status: true, refundAmountPaise: true },
          },
          shipments: { select: { deliveredAt: true } },
          statusEvents: { where: { toStatus: "DELIVERED" }, select: { createdAt: true }, orderBy: { createdAt: "desc" }, take: 1
          },
        },
      });

      if (!order || order.userId !== userId) throw notFound("Order not found");
      if (order.status !== "DELIVERED") {
        throw badRequest("Returns can only be requested after delivery");
      }

      const deliveredAt = Math.max(0, ...order.shipments.map((s) => s.deliveredAt?.getTime() ?? 0), ...order.statusEvents.map((event) => event.createdAt.getTime()));
      if (!deliveredAt || deliveredAt > Date.now()) throw badRequest("Delivery date is unavailable. Contact customer support.");
      if (Date.now() - deliveredAt > shippingReturns.returnWindowDays * 86400000) {
        throw badRequest(`The ${shippingReturns.returnWindowDays}-day return window has ended. Contact support for assistance.`);
      }
      if (order.discountPaise > 0 && order.items.some((i) => i.discountPaise === null)) {
        throw badRequest("This older order requires manual refund calculation. Contact customer support.");
      }
      const item = order.items.find(
        (candidate) => candidate.id === orderItemId,
      );
      if (!item) throw notFound("Order item not found");

      const itemRequests = order.returnRequests.filter(
        (request) => request.orderItemId === item.id,
      );

      let refundAmountPaise: number;
      try {
        refundAmountPaise = calculateReturnRefundPaise({
          lineTotalPaise: item.lineTotalPaise,
          discountPaise: item.discountPaise,
          orderedQuantity: item.quantity,
          previouslyReservedQuantity: getReservedReturnQuantity(itemRequests),
          requestedQuantity: quantity,
          previouslyReservedRefundPaise: itemRequests.filter((r) => QUANTITY_RESERVING_RETURN_STATUSES.some((s) => s === r.status)).reduce((sum, r) => sum + r.refundAmountPaise, 0),
        });
      } catch (error) {
        if (error instanceof Error) throw badRequest(error.message);
        throw error;
      }

      const returnRequest = await tx.returnRequest.create({
        data: {
          orderId: order.id,
          orderItemId: item.id,
          userId,
          reason,
          quantity,
          refundAmountPaise,
        },
      });

      return {
        id: returnRequest.id,
        status: returnRequest.status,
        quantity: returnRequest.quantity,
        refundAmountPaise: returnRequest.refundAmountPaise,
      };
    });

    res.status(201).json({
      data: {
        ...created,
        refundAmount: created.refundAmountPaise / 100,
      },
    });
  },
);

returnsRouter.get("/", requireAuth, async (req, res) => {
  const requests = await prisma.returnRequest.findMany({
    where: { userId: req.user!.sub },
    include: {
      order: true,
      orderItem: true,
      paymentRefund: true,
      manualRefund: true,
    },
    orderBy: { createdAt: "desc" },
  });

  res.json({
    data: requests.map((request) => ({
      id: request.id,
      orderNumber: request.order.orderNumber,
      orderItemId: request.orderItemId,
      productName: request.orderItem.productName,
      quantity: request.quantity,
      status: request.status,
      refundAmount: request.refundAmountPaise / 100,
      refundAmountPaise: request.refundAmountPaise,
      gatewayRefund: request.paymentRefund
        ? {
            amountPaise: request.paymentRefund.amountPaise,
            status: request.paymentRefund.status,
          }
        : null,
      manualRefund: request.manualRefund
        ? {
            amountPaise: request.manualRefund.amountPaise,
            status: request.manualRefund.status,
            method: request.manualRefund.method,
          }
        : null,
      createdAt: request.createdAt,
    })),
  });
});

// Admin-only return operations.
export const adminReturnsRouter = Router();
adminReturnsRouter.use(requireAuth, requireRole("ADMIN"));

adminReturnsRouter.get(
  "/returns",
  validate({ query: z.object({ status: returnStatusSchema.optional() }) }),
  async (req, res) => {
    const status = req.query.status as
      (typeof returnStatuses)[number] | undefined;
    const requests = await prisma.returnRequest.findMany({
      where: status ? { status } : {},
      include: {
        order: {
          include: { items: true, payments: true, codCollection: true },
        },
        orderItem: true,
        refunds: true,
        paymentRefund: true,
        manualRefund: true,
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ data: requests });
  },
);

// Only physical/inspection workflow transitions are accepted here.
// REFUND_PENDING and COMPLETED can only be reached by the refund service.
adminReturnsRouter.patch(
  "/returns/:id",
  validate({
    params: returnIdParams,
    body: z.object({
      status: z.enum(["APPROVED", "RECEIVED", "INSPECTED", "REJECTED"]),
    }),
  }),
  async (req, res) => {
    const id = String(req.params.id);
    const target = req.body.status as
      "APPROVED" | "RECEIVED" | "INSPECTED" | "REJECTED";
    const current = await prisma.returnRequest.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!current) throw notFound("Return request not found");

    const allowed: Record<string, string[]> = {
      REQUESTED: ["APPROVED", "REJECTED"],
      APPROVED: ["RECEIVED"],
      RECEIVED: ["INSPECTED"],
    };

    if (current.status === target) {
      return res.json({ data: current });
    }
    if (!allowed[current.status]?.includes(target)) {
      throw badRequest(
        `Invalid return transition: ${current.status} -> ${target}`,
      );
    }

    const changed = await prisma.returnRequest.updateMany({
      where: { id, status: current.status },
      data: { status: target },
    });

    if (changed.count !== 1) {
      const latest = await prisma.returnRequest.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (latest?.status === target) return res.json({ data: latest });
      throw badRequest(
        "Return was updated by another admin. Refresh and try again.",
      );
    }

    const updated = await prisma.returnRequest.findUniqueOrThrow({
      where: { id },
    });
    res.json({ data: updated });
  },
);

adminReturnsRouter.post(
  "/returns/:id/refund/prepare",
  validate({ params: returnIdParams }),
  async (req, res) => {
    const result = await prepareReturnRefund(String(req.params.id));
    res.json({ data: result });
  },
);

adminReturnsRouter.post(
  "/returns/:id/refund/gateway/process",
  validate({ params: returnIdParams }),
  async (req, res) => {
    const id = String(req.params.id);
    const result = await processReturnGatewayRefund(id);
    await notifyCustomerIfRefundCompleted(id);
    res.json({ data: result });
  },
);

adminReturnsRouter.post(
  "/returns/:id/refund/gateway/reconcile",
  validate({ params: returnIdParams }),
  async (req, res) => {
    const id = String(req.params.id);
    const result = await reconcileReturnGatewayRefund(id);
    await notifyCustomerIfRefundCompleted(id);
    res.json({ data: result });
  },
);

adminReturnsRouter.post(
  "/returns/:id/refund/gateway/attach-provider-id",
  validate({
    params: returnIdParams,
    body: z.object({ providerRefundId: z.string().trim().min(6).max(128) }),
  }),
  async (req, res) => {
    const id = String(req.params.id);
    const result = await attachProviderRefundIdForReconciliation(
      id,
      req.body.providerRefundId,
    );
    await notifyCustomerIfRefundCompleted(id);
    res.json({ data: result });
  },
);

adminReturnsRouter.post(
  "/returns/:id/refund/manual/confirm",
  validate({
    params: returnIdParams,
    body: z.object({
      method: z.enum(["UPI", "BANK_TRANSFER"]),
      transactionReference: z.string().trim().min(3).max(128),
    }),
  }),
  async (req, res) => {
    const id = String(req.params.id);
    const result = await confirmManualReturnRefund({
      returnRequestId: id,
      method: req.body.method,
      transactionReference: req.body.transactionReference,
      processedBy: req.user!.sub,
    });
    await notifyCustomerIfRefundCompleted(id);
    res.json({ data: result });
  },
);
