import { Router, Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { notFound, conflict } from "../../lib/errors";
import { apiLimiter } from "../../middleware/errorHandler";
import { getOrCreateCart } from "../cart/cart.session";
import { checkCheckoutServiceability } from "./checkout.serviceability";
import { validate } from "../../middleware/validate";
import { requireAuth, requireRole } from "../../middleware/auth";
import { notifyOrderShipped } from "../email/order.emails";
import { env } from "../../config/env";
import { checkShiprocketServiceability } from "./shiprocket.client";
import { prepareShiprocketShipment } from "./shiprocket.fulfilment";
import { createPrepaidShiprocketOrder } from "./shiprocket.create";
import { quotePackedShipment, runShiprocketAction } from "./shiprocket.actions";
import { canTransitionOrderStatus } from "../order/order.transitions";

// Shipping is stored as data; carrier integration is a future provider
// implementation (Shiprocket/Delhivery/etc.) and plugs into Shipment records.

export const shippingRouter = Router();
shippingRouter.post("/availability", requireAuth, apiLimiter(60000, 15), validate({ body: z.object({ pincode: z.string().regex(/^[1-9]\d{5}$/), cod: z.boolean().default(false) }) }), async (req, res) => {
  res.json({ data: await checkCheckoutServiceability(await getOrCreateCart(req), req.body.pincode, req.body.cod) });
});

// Customer-facing tracking by order number (owner-scoped).
shippingRouter.get(
  "/track/:orderNumber",
  requireAuth,
  validate({ params: z.object({ orderNumber: z.string().min(6).max(40) }) }),
  async (req: Request, res: Response) => {
    const order = await prisma.order.findUnique({
      where: { orderNumber: String(req.params.orderNumber) },
      include: { shipments: true },
    });
    if (!order || order.userId !== req.user!.sub)
      throw notFound("Shipment not found");
    res.json({
      data: order.shipments.map((s) => ({
        carrier: s.carrier,
        trackingNumber: s.trackingNumber,
        status: s.status,
        shippedAt: s.shippedAt,
        deliveredAt: s.deliveredAt,
      })),
    });
  },
);

export const adminShippingRouter = Router();
adminShippingRouter.use(requireAuth, requireRole("ADMIN"));

adminShippingRouter.patch(
  "/shipments/:id",
  validate({
    params: z.object({ id: z.string().min(10).max(40) }),
    body: z.object({
      carrier: z.string().max(80).optional(),
      trackingNumber: z.string().max(80).optional(),
      status: z
        .enum([
          "PENDING",
          "IN_TRANSIT",
          "OUT_FOR_DELIVERY",
          "DELIVERED",
          "EXCEPTION",
        ])
        .optional(),
    }),
  }),
  async (req: Request, res: Response) => {
    const shipment = await prisma.shipment.findUnique({
      where: { id: String(req.params.id) },
      select: { id: true, orderId: true },
    });

    if (!shipment) throw notFound("Shipment not found");

    const { carrier, trackingNumber, status } = req.body;

    const result = await prisma.$transaction(async (tx) => {
      // Lock the order to serialize shipment and order-status changes.
      await tx.$queryRaw`
        SELECT id FROM "Order"
        WHERE id = ${shipment.orderId}
        FOR UPDATE
      `;

      const current = await tx.shipment.findUnique({
        where: { id: shipment.id },
        include: { order: true },
      });

      if (!current) throw notFound("Shipment not found");

      if (current.provider !== null) {
        throw conflict(
          "SHIPMENT_PROVIDER_MANAGED",
          "This shipment is managed by its assigned shipping provider.",
        );
      }

      const updated = await tx.shipment.update({
        where: { id: current.id },
        data: {
          carrier,
          trackingNumber,
          status,
          shippedAt:
            status && status !== "PENDING" && !current.shippedAt
              ? new Date()
              : undefined,
          deliveredAt:
            status === "DELIVERED" && !current.deliveredAt
              ? new Date()
              : undefined,
        },
      });

      let orderTransitionedToShipped = false;

      let targetOrderStatus:
        | "SHIPPED"
        | "DELIVERED"
        | null = null;

      if (
        status === "IN_TRANSIT" ||
        status === "OUT_FOR_DELIVERY"
      ) {
        targetOrderStatus = "SHIPPED";
      } else if (status === "DELIVERED") {
        targetOrderStatus = "DELIVERED";
      }

      if (
        targetOrderStatus &&
        current.order.status !== targetOrderStatus
      ) {
        if (
          !canTransitionOrderStatus(
            current.order.status,
            targetOrderStatus,
          )
        ) {
          throw conflict(
            "INVALID_ORDER_TRANSITION",
            `Cannot transition order from ${current.order.status} to ${targetOrderStatus}.`,
          );
        }

        await tx.order.update({
          where: { id: current.orderId },
          data: { status: targetOrderStatus },
        });

        await tx.orderStatusEvent.create({
          data: {
            orderId: current.orderId,
            fromStatus: current.order.status,
            toStatus: targetOrderStatus,
            actorId: req.user!.sub,
          },
        });

        orderTransitionedToShipped =
          targetOrderStatus === "SHIPPED";
      }

      return {
        shipment: updated,
        orderNumber: current.order.orderNumber,
        orderTransitionedToShipped,
      };
    });

    if (result.orderTransitionedToShipped) {
      notifyOrderShipped(result.orderNumber);
    }

    res.json({ data: result.shipment });
  },
);

// Confirm the final packed parcel measurements before Shiprocket preparation.
adminShippingRouter.patch(
  "/shipments/:id/package",
  validate({
    params: z.object({ id: z.string().min(10).max(40) }),
    body: z.object({
      packagingWeightGrams: z.number().int().min(0).max(100000),
      lengthCm: z.number().positive().max(1000),
      widthCm: z.number().positive().max(1000),
      heightCm: z.number().positive().max(1000),
    }),
  }),
  async (req: Request, res: Response) => {
    const { id } = req.params as { id: string };
    const body = req.body as {
      packagingWeightGrams: number;
      lengthCm: number;
      widthCm: number;
      heightCm: number;
    };
    const updated = await prisma.$transaction(async tx => {
    const found = await tx.shipment.findUnique({ where: { id }, select: { orderId: true } });
    if (!found) throw notFound("Shipment not found");
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${found.orderId} FOR UPDATE`;
    const shipment = await tx.shipment.findUnique({
      where: { id },
      include: { order: { include: { items: true } } },
    });
    if (!shipment) throw notFound("Shipment not found");
    if (shipment.provider && shipment.provider !== "SHIPROCKET") {
      throw conflict(
        "SHIPMENT_PROVIDER_MANAGED",
        "This shipment is managed by another shipping provider.",
      );
    }
    if (shipment.shiprocketCreateStatus !== "NOT_STARTED" || shipment.shiprocketShipmentId) {
      throw conflict("SHIPMENT_PACKAGE_LOCKED", "Package measurements are locked after external creation starts.");
    }
    const missingWeight = shipment.order.items.filter(
      (item) => item.unitWeightGrams == null,
    );
    if (missingWeight.length) {
      throw conflict("PRODUCT_WEIGHT_MISSING", "Add product weights to all products and create a new order before confirming parcel weight.");
    }
    const productWeightGrams = shipment.order.items.reduce(
      (total, item) => total + (item.unitWeightGrams ?? 0) * item.quantity,
      0,
    );
    return tx.shipment.update({
      where: { id },
      data: {
        productWeightGrams,
        packagingWeightGrams: body.packagingWeightGrams,
        weightGrams: productWeightGrams + body.packagingWeightGrams,
        lengthCm: body.lengthCm,
        widthCm: body.widthCm,
        heightCm: body.heightCm,
        packageVerifiedAt: new Date(),
      },
    });
    });
    res.json({ data: updated });
  },
);

// Check Shiprocket courier availability and rates.
adminShippingRouter.get(
  "/shipping/serviceability",
  validate({
    query: z.object({
      deliveryPincode: z
        .string()
        .regex(/^\d{6}$/, "Enter a valid 6-digit delivery PIN code"),
      cod: z.enum(["true", "false"]).default("false"),
      weightKg: z.coerce.number().positive().max(100).optional(),
      lengthCm: z.coerce.number().positive().max(1000).optional(),
      breadthCm: z.coerce.number().positive().max(1000).optional(),
      heightCm: z.coerce.number().positive().max(1000).optional(),
    }),
  }),
  async (req: Request, res: Response) => {
    if (env.SHIPROCKET_ENABLED !== "true") {
      return res.status(503).json({
        message: "Shiprocket integration is currently disabled.",
      });
    }

    const { deliveryPincode, cod, weightKg, lengthCm, breadthCm, heightCm } =
      req.query as unknown as {
        deliveryPincode: string;
        cod: "true" | "false";
        weightKg?: number;
        lengthCm?: number;
        breadthCm?: number;
        heightCm?: number;
      };
    if (!weightKg || !lengthCm || !breadthCm || !heightCm) {
      return res.status(400).json({
        code: "PACKAGE_MEASUREMENTS_REQUIRED",
        message:
          "Provide the actual packed parcel weight and dimensions. Default package measurements are not used.",
      });
    }

    const result = await checkShiprocketServiceability({
      deliveryPincode,
      cod: cod === "true",
      weightKg,
      lengthCm,
      breadthCm,
      heightCm,
    });

    res.json({
      data: result,
      package: { weightKg, lengthCm, breadthCm, heightCm },
    });
  },
);

// Prepare an order for Shiprocket locally. This deliberately does not create
// an external Shiprocket order; that must remain a separate explicit action.
adminShippingRouter.post(
  "/shipping/orders/:orderNumber/shiprocket/prepare",
  validate({
    params: z.object({ orderNumber: z.string().min(6).max(40) }),
  }),
  async (req: Request, res: Response) => {
    const result = await prepareShiprocketShipment(
      String(req.params.orderNumber),
      req.user!.sub,
      req.ip,
    );
    res.json({ data: result });
  },
);


// Explicit external write: creates a Shiprocket order for an eligible prepaid
// shipment. Partial COD is explicitly gated by configuration until verified.
// AWB assignment and pickup remain separate actions.
adminShippingRouter.post(
  "/shipping/orders/:orderNumber/shiprocket/create",
  validate({
    params: z.object({ orderNumber: z.string().min(6).max(40) }),
  }),
  async (req: Request, res: Response) => {
    const result = await createPrepaidShiprocketOrder(
      String(req.params.orderNumber),
      req.user!.sub,
      req.ip,
    );
    res.status(201).json({ data: result });
  },
);

adminShippingRouter.get("/shipments/:id/shiprocket/quotes", validate({ params: z.object({ id: z.string().min(10).max(40) }) }), async (req, res) => {
  res.json({ data: await quotePackedShipment(String(req.params.id)) });
});

adminShippingRouter.post("/shipments/:id/shiprocket/action", validate({
  params: z.object({ id: z.string().min(10).max(40) }),
  body: z.discriminatedUnion("action", [
    z.object({ action: z.literal("AWB"), courierId: z.number().int().positive() }),
    z.object({ action: z.enum(["PICKUP", "LABEL", "MANIFEST"]) }),
  ]),
}), async (req, res) => {
  const { action, courierId } = req.body;
  res.json({ data: await runShiprocketAction(String(req.params.id), action, req.user!.sub, courierId) });
});
