import { Router } from "express";
import type { OrderStatus, Prisma } from "@prisma/client";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { canTransitionOrderStatus } from "../order/order.transitions";
import { notifyOrderShipped } from "../email/order.emails";

export const shiprocketWebhookRouter = Router();

const trackingPayloadSchema = z
  .object({
    awb: z.union([z.string(), z.number()]).transform(String),
    courier_name: z.string().optional(),
    current_status: z.string().optional(),
    current_status_id: z.union([z.number(), z.string()]).optional(),
    shipment_status: z.string().optional(),
    shipment_status_id: z.union([z.number(), z.string()]).optional(),
    current_timestamp: z.string().optional(),
    scans: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();

type ShipmentTrackingStatus =
  | "PENDING"
  | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "EXCEPTION";

const parseStatusCode = (value: unknown): number | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseProviderTimestamp = (value?: string): Date | null => {
  if (!value) return null;
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return parsed;

  // Shiprocket sample: DD MM YYYY HH:mm:ss
  const match = value.match(/^(\d{2}) (\d{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, day, month, year, hour, minute, second] = match;
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return Number.isNaN(date.getTime()) ? null : date;
};

const mapTrackingStatus = (
  statusCode: number | null,
  statusText: string,
): ShipmentTrackingStatus | null => {
  if (statusCode === 7) return "DELIVERED";
  if (statusCode === 17) return "OUT_FOR_DELIVERY";
  if ([6, 18, 22, 38, 39, 42, 48, 49, 50, 51, 54, 55, 56, 57, 59, 68].includes(statusCode ?? -1)) {
    return "IN_TRANSIT";
  }
  if (
    [
      8, 9, 10, 12, 13, 14, 16, 20, 21, 22, 23, 24, 25, 40, 41, 44,
      45, 46, 47, 71, 72, 75, 76, 77, 78,
    ].includes(statusCode ?? -1)
  ) {
    return "EXCEPTION";
  }

  const normalized = statusText.trim().toUpperCase().replace(/[_-]+/g, " ");
  if (normalized === "DELIVERED") return "DELIVERED";
  if (normalized === "OUT FOR DELIVERY") return "OUT_FOR_DELIVERY";
  if (
    ["IN TRANSIT", "SHIPPED", "PICKED UP", "HANDED OVER TO COURIER"].includes(
      normalized,
    )
  ) {
    return "IN_TRANSIT";
  }
  if (
    [
      "CANCELLED",
      "CANCELED",
      "RTO INITIATED",
      "RTO IN TRANSIT",
      "RTO DELIVERED",
      "LOST",
      "DAMAGED",
      "DESTROYED",
      "UNDELIVERED",
      "PICKUP EXCEPTION",
    ].includes(normalized)
  ) {
    return "EXCEPTION";
  }
  if (["PENDING", "AWB ASSIGNED", "PICKUP SCHEDULED"].includes(normalized)) {
    return "PENDING";
  }
  return null;
};

const transitionOrderForTracking = async (
  tx: Prisma.TransactionClient,
  order: { id: string; orderNumber: string; status: OrderStatus },
  target: "SHIPPED" | "DELIVERED",
) => {
  const path: OrderStatus[] =
    target === "DELIVERED"
      ? order.status === "CONFIRMED"
        ? ["PROCESSING", "SHIPPED", "DELIVERED"]
        : order.status === "PROCESSING"
          ? ["SHIPPED", "DELIVERED"]
          : ["DELIVERED"]
      : order.status === "CONFIRMED"
        ? ["PROCESSING", "SHIPPED"]
        : ["SHIPPED"];

  let currentStatus = order.status;
  let transitionedToShipped = false;

  for (const nextStatus of path) {
    if (currentStatus === nextStatus) continue;
    if (!canTransitionOrderStatus(currentStatus, nextStatus)) {
      return { applied: false, transitionedToShipped: false };
    }

    await tx.order.update({
      where: { id: order.id },
      data: { status: nextStatus },
    });
    await tx.orderStatusEvent.create({
      data: {
        orderId: order.id,
        fromStatus: currentStatus,
        toStatus: nextStatus,
        note: "Updated from Shiprocket tracking webhook",
        actorId: null,
      },
    });
    if (nextStatus === "SHIPPED") transitionedToShipped = true;
    currentStatus = nextStatus;
  }

  return { applied: true, transitionedToShipped };
};

// Mounted at /webhooks/carrier-updates. The root is canonical; retain the
// previously exposed duplicated path for existing provider configurations.
shiprocketWebhookRouter.post(["/", "/carrier-updates"], async (req, res, next) => {
  try {
    const configuredToken = env.SHIPROCKET_WEBHOOK_TOKEN;
    if (!configuredToken) {
      return res.status(503).json({ error: "Carrier webhook is not configured" });
    }

    const suppliedToken = req.get("x-api-key") ?? "";
    const expected = Buffer.from(configuredToken);
    const supplied = Buffer.from(suppliedToken);
    const authorized =
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected);

    if (!authorized) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const parsed = trackingPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid tracking payload" });
    }

    const payload = parsed.data;
    const latestScan = payload.scans?.[payload.scans.length - 1];
    const scanStatusCode = latestScan
      ? parseStatusCode(latestScan["sr-status"])
      : null;
    const statusCode =
      parseStatusCode(payload.shipment_status_id) ??
      scanStatusCode ??
      parseStatusCode(payload.current_status_id);
    const providerStatus =
      payload.shipment_status?.trim() ||
      payload.current_status?.trim() ||
      (typeof latestScan?.["sr-status-label"] === "string"
        ? latestScan["sr-status-label"]
        : "UNKNOWN");
    const targetShipmentStatus = mapTrackingStatus(
      statusCode,
      providerStatus,
    );
    const providerEventAt =
      parseProviderTimestamp(payload.current_timestamp) ??
      (typeof latestScan?.date === "string"
        ? parseProviderTimestamp(latestScan.date)
        : null) ??
      new Date();

    const result = await prisma.$transaction(async (tx) => {
      const matches = await tx.shipment.findMany({
        where: {
          provider: "SHIPROCKET",
          shiprocketAwbCode: payload.awb.trim(),
        },
        select: { id: true, orderId: true },
        take: 2,
      });

      if (matches.length !== 1) {
        return {
          acknowledged: true,
          matched: false,
          reason: matches.length > 1 ? "AMBIGUOUS_AWB" : "UNKNOWN_AWB",
          transitionedToShipped: false,
          orderNumber: null as string | null,
        };
      }

      const match = matches[0];
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${match.orderId} FOR UPDATE`;

      const shipment = await tx.shipment.findUnique({
        where: { id: match.id },
        include: { order: true },
      });
      if (!shipment) {
        return {
          acknowledged: true,
          matched: false,
          reason: "SHIPMENT_NOT_FOUND",
          transitionedToShipped: false,
          orderNumber: null as string | null,
        };
      }

      if (
        shipment.lastTrackingSyncAt &&
        providerEventAt.getTime() < shipment.lastTrackingSyncAt.getTime()
      ) {
        return {
          acknowledged: true,
          matched: true,
          reason: "STALE_EVENT",
          transitionedToShipped: false,
          orderNumber: shipment.order.orderNumber,
        };
      }

      if (
        shipment.status === "DELIVERED" &&
        targetShipmentStatus !== "DELIVERED"
      ) {
        return {
          acknowledged: true,
          matched: true,
          reason: "TERMINAL_DELIVERY",
          transitionedToShipped: false,
          orderNumber: shipment.order.orderNumber,
        };
      }

      let orderTransitionedToShipped = false;
      if (
        targetShipmentStatus === "IN_TRANSIT" ||
        targetShipmentStatus === "OUT_FOR_DELIVERY"
      ) {
        const transition = await transitionOrderForTracking(
          tx,
          shipment.order,
          "SHIPPED",
        );
        if (!transition.applied) {
          return {
            acknowledged: true,
            matched: true,
            reason: "ORDER_STATE_BLOCKED",
            transitionedToShipped: false,
            orderNumber: shipment.order.orderNumber,
          };
        }
        orderTransitionedToShipped = transition.transitionedToShipped;
      } else if (targetShipmentStatus === "DELIVERED") {
        const transition = await transitionOrderForTracking(
          tx,
          shipment.order,
          "DELIVERED",
        );
        if (!transition.applied) {
          return {
            acknowledged: true,
            matched: true,
            reason: "ORDER_STATE_BLOCKED",
            transitionedToShipped: false,
            orderNumber: shipment.order.orderNumber,
          };
        }
      }

      const shipmentStatus = targetShipmentStatus ?? shipment.status;
      const updated = await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          carrier: payload.courier_name?.trim() || shipment.carrier,
          trackingNumber: payload.awb.trim(),
          providerStatus,
          status: shipmentStatus,
          shippedAt:
            shipmentStatus !== "PENDING" && !shipment.shippedAt
              ? providerEventAt
              : undefined,
          deliveredAt:
            shipmentStatus === "DELIVERED"
              ? shipment.deliveredAt ?? providerEventAt
              : undefined,
          lastTrackingSyncAt: providerEventAt,
        },
      });

      return {
        acknowledged: true,
        matched: true,
        reason: "UPDATED",
        transitionedToShipped: orderTransitionedToShipped,
        orderNumber: shipment.order.orderNumber,
        shipmentId: updated.id,
        status: updated.status,
      };
    });

    if (result.transitionedToShipped && result.orderNumber) {
      // Notifications are best-effort; webhook acknowledgement must remain fast.
      void Promise.resolve(notifyOrderShipped(result.orderNumber)).catch(
        () => undefined,
      );
    }

    return res.status(200).json({ data: result });
  } catch (error) {
    return next(error);
  }
});
