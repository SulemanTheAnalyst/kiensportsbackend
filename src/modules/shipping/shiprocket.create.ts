import { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import {
  createShiprocketOrder,
  type ShiprocketCreateOrderPayload,
} from "./shiprocket.client";

type ShippingAddress = {
  firstName: string;
  lastName: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
};

const readAddress = (value: Prisma.JsonValue): ShippingAddress => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("Order shipping address is incomplete.");
  }
  const a = value as Record<string, Prisma.JsonValue>;
  const required = ["firstName", "lastName", "line1", "city", "state", "pincode", "phone"];
  for (const key of required) {
    if (typeof a[key] !== "string" || !(a[key] as string).trim()) {
      throw badRequest("Order shipping address is missing " + key + ".");
    }
  }
  const pincode = String(a.pincode).trim();
  const rawPhone = String(a.phone).replace(/\D/g, "");
  const phone = rawPhone.startsWith("91") && rawPhone.length === 12 ? rawPhone.slice(2) : rawPhone;
  if (!/^\d{6}$/.test(pincode)) throw badRequest("Order has an invalid delivery PIN code.");
  if (!/^[6-9]\d{9}$/.test(phone)) throw badRequest("Order has an invalid Indian contact phone number.");
  return {
    firstName: String(a.firstName).trim(),
    lastName: String(a.lastName).trim(),
    line1: String(a.line1).trim(),
    line2: typeof a.line2 === "string" ? a.line2.trim() : undefined,
    city: String(a.city).trim(),
    state: String(a.state).trim(),
    pincode,
    phone,
  };
};

const wholeRupees = (paise: number, label: string): number => {
  if (!Number.isSafeInteger(paise) || paise < 0 || paise % 100 !== 0) {
    throw badRequest(
      `${label} must resolve to a whole rupee amount before it can be sent to Shiprocket.`,
    );
  }
  return paise / 100;
};

/**
 * Creates only prepaid Shiprocket orders. COD is intentionally blocked until
 * partial-COD collection amount semantics are confirmed with Shiprocket.
 *
 * The local IN_PROGRESS reservation is committed before the network call.
 * Any uncertain result is marked UNKNOWN and must be reconciled manually;
 * this function never blindly retries a non-idempotent create request.
 */
export const createPrepaidShiprocketOrder = async (
  orderNumber: string,
  actorId: string,
  ip?: string,
) => {
  if (env.SHIPROCKET_ENABLED !== "true") {
    throw conflict("SHIPROCKET_DISABLED", "Shiprocket integration is disabled.");
  }
  if (!env.SHIPROCKET_PICKUP_LOCATION.trim()) {
    throw badRequest("SHIPROCKET_PICKUP_LOCATION must match a pickup location configured in Shiprocket.");
  }

  const reservation = await prisma.$transaction(async (tx) => {
    const found = await tx.order.findUnique({
      where: { orderNumber },
      select: { id: true },
    });
    if (!found) throw notFound("Order not found");

    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${found.id} FOR UPDATE`;
    const order = await tx.order.findUniqueOrThrow({
      where: { id: found.id },
      include: { items: true, payments: true, shipments: true },
    });

    if (order.paymentMode !== "PREPAID") {
      throw badRequest(
        "Shiprocket creation is currently enabled only for prepaid orders. COD remains blocked until partial-COD collection is verified.",
      );
    }
    if (!["CONFIRMED", "PROCESSING"].includes(order.status) || order.paymentStatus !== "PAID") {
      throw badRequest("Shiprocket creation requires a CONFIRMED or PROCESSING, fully paid order.");
    }
    const verifiedPayment = order.payments.some(
      (p) => p.purpose === "ORDER_PAYMENT" && p.status === "CAPTURED" && p.webhookVerifiedAt !== null,
    );
    if (!verifiedPayment) {
      throw badRequest("A verified captured prepaid payment is required before Shiprocket creation.");
    }
    if (!order.items.length) throw badRequest("Cannot create a shipment for an order with no items.");

    const shipment = order.shipments.find((s) => s.provider === "SHIPROCKET");
    if (!shipment) throw badRequest("Prepare this order for Shiprocket before creating the external order.");
    if (order.shipments.length !== 1) {
      throw conflict("SHIPMENT_STATE_AMBIGUOUS", "This release supports exactly one shipment record per order.");
    }
    if (
      !shipment.packageVerifiedAt ||
      !shipment.weightGrams ||
      !shipment.lengthCm ||
      !shipment.widthCm ||
      !shipment.heightCm
    ) {
      throw badRequest("Confirm the final packed weight and parcel dimensions before creating the Shiprocket order.");
    }
    if (shipment.shiprocketCreateStatus === "CREATED" || shipment.shiprocketOrderId || shipment.shiprocketShipmentId) {
      throw conflict("SHIPROCKET_ORDER_ALREADY_CREATED", "A Shiprocket order already exists for this shipment.");
    }
    if (shipment.shiprocketCreateStatus === "IN_PROGRESS" || shipment.shiprocketCreateStatus === "UNKNOWN") {
      throw conflict(
        "SHIPROCKET_CREATE_RECONCILIATION_REQUIRED",
        "The previous Shiprocket create attempt may have reached Shiprocket. Reconcile it before any retry.",
      );
    }
    if (shipment.shiprocketCreateStatus === "FAILED") {
      throw conflict(
        "SHIPROCKET_CREATE_FAILED_REVIEW",
        "The previous Shiprocket create attempt failed. Review its error and reconcile the Shiprocket account before retrying.",
      );
    }

    const address = readAddress(order.shippingAddress);
    const lineGrossPaise = order.items.reduce((sum, item) => sum + item.lineTotalPaise, 0);
    const itemDiscountPaise = order.items.reduce((sum, item) => sum + (item.discountPaise ?? 0), 0);
    if (lineGrossPaise !== order.subtotalPaise || itemDiscountPaise !== order.discountPaise) {
      throw badRequest("Order item totals do not reconcile with the saved order totals. Manual review is required.");
    }

    const orderItems = order.items.map((item) => {
      const discountPaise = item.discountPaise ?? 0;
      const netLinePaise = item.lineTotalPaise - discountPaise;
      if (netLinePaise < 0 || netLinePaise % item.quantity !== 0) {
        throw badRequest(`Discount allocation for SKU ${item.sku} cannot be represented safely in Shiprocket.`);
      }
      const netUnitPaise = netLinePaise / item.quantity;
      return {
        name: item.productName,
        sku: item.sku,
        units: item.quantity,
        selling_price: wholeRupees(netUnitPaise, `Selling price for SKU ${item.sku}`),
      };
    });

    const netMerchandisePaise = order.subtotalPaise - order.discountPaise;
    const subTotal = wholeRupees(netMerchandisePaise, "Discounted merchandise subtotal");
    const shippingCharges = wholeRupees(order.shippingPaise, "Shipping charge");
    const expectedTotalPaise = netMerchandisePaise + order.shippingPaise + order.taxPaise;
    if (expectedTotalPaise !== order.totalPaise) {
      throw badRequest("Order total does not reconcile with merchandise, discount, shipping and tax. Manual review is required.");
    }
    wholeRupees(order.taxPaise, "Tax amount");

    const reference = shipment.shiprocketReference ?? `KIEN-${order.orderNumber}`;
    if (reference.length > 50) throw badRequest("Generated Shiprocket order reference exceeds 50 characters.");

    const updated = await tx.shipment.update({
      where: { id: shipment.id },
      data: {
        shiprocketReference: reference,
        shiprocketCreateStatus: "IN_PROGRESS",
        shiprocketCreateAttemptedAt: new Date(),
        shiprocketCreateError: null,
      },
    });
    await tx.auditLog.create({
      data: {
        actorId,
        action: "SHIPROCKET_ORDER_CREATE_STARTED",
        entity: "Shipment",
        entityId: shipment.id,
        diff: { orderNumber: order.orderNumber, reference, paymentMode: "PREPAID" },
        ip: ip ?? null,
      },
    });

    const fullName = [address.firstName, address.lastName].filter(Boolean).join(" ");
    const payload: ShiprocketCreateOrderPayload = {
      order_id: reference,
      order_date: new Date().toISOString().slice(0, 19).replace("T", " "),
      pickup_location: env.SHIPROCKET_PICKUP_LOCATION,
      billing_customer_name: address.firstName,
      billing_last_name: address.lastName || address.firstName,
      billing_address: address.line1,
      billing_address_2: address.line2,
      billing_city: address.city,
      billing_pincode: Number(address.pincode),
      billing_state: address.state,
      billing_country: "India",
      billing_email: order.email,
      billing_phone: Number(address.phone),
      shipping_customer_name: address.firstName,
      shipping_last_name: address.lastName || address.firstName,
      shipping_address: address.line1,
      shipping_address_2: address.line2,
      shipping_city: address.city,
      shipping_pincode: Number(address.pincode),
      shipping_state: address.state,
      shipping_country: "India",
      shipping_email: order.email,
      shipping_phone: Number(address.phone),
      shipping_is_billing: true,
      order_items: orderItems,
      payment_method: "Prepaid",
      sub_total: subTotal,
      shipping_charges: shippingCharges,
      length: shipment.lengthCm!.toNumber(),
      breadth: shipment.widthCm!.toNumber(),
      height: shipment.heightCm!.toNumber(),
      weight: shipment.weightGrams / 1000,
    };

    return { shipmentId: updated.id, orderNumber: order.orderNumber, reference, payload, customerName: fullName };
  }, { timeout: 15000 });

  try {
    const remote = await createShiprocketOrder(reservation.payload);
    const shiprocketOrderId = String(remote.order_id);
    const shiprocketShipmentId = String(remote.shipment_id);

    const shipment = await prisma.shipment.update({
      where: { id: reservation.shipmentId },
      data: {
        shiprocketOrderId,
        shiprocketShipmentId,
        shiprocketCreateStatus: "CREATED",
        shiprocketCreateError: null,
        providerStatus: typeof remote.status === "string" || typeof remote.status === "number"
          ? String(remote.status)
          : "ORDER_CREATED",
      },
    });
    await prisma.auditLog.create({
      data: {
        actorId,
        action: "SHIPROCKET_ORDER_CREATED",
        entity: "Shipment",
        entityId: shipment.id,
        diff: {
          orderNumber: reservation.orderNumber,
          shiprocketOrderId,
          shiprocketShipmentId,
          reference: reservation.reference,
        },
        ip: ip ?? null,
      },
    });

    return {
      shipment,
      orderNumber: reservation.orderNumber,
      shiprocket: { orderId: shiprocketOrderId, shipmentId: shiprocketShipmentId },
      nextStep: "Shiprocket order created. Assign an AWB and schedule pickup only after reviewing the shipment in Shiprocket.",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown Shiprocket create error";
    // Any thrown result is treated as uncertain. Do not retry POST automatically.
    await prisma.shipment.update({
      where: { id: reservation.shipmentId },
      data: {
        shiprocketCreateStatus: "UNKNOWN",
        shiprocketCreateError: message.slice(0, 1000),
      },
    });
    await prisma.auditLog.create({
      data: {
        actorId,
        action: "SHIPROCKET_ORDER_CREATE_UNKNOWN",
        entity: "Shipment",
        entityId: reservation.shipmentId,
        diff: { orderNumber: reservation.orderNumber, reference: reservation.reference },
        ip: ip ?? null,
      },
    });
    throw conflict(
      "SHIPROCKET_CREATE_OUTCOME_UNKNOWN",
      "Shiprocket did not return a confirmed result. The attempt is locked against duplicate creation and requires reconciliation.",
    );
  }
};
