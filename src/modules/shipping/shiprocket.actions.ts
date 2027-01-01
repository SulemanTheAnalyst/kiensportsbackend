import { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { checkShiprocketServiceability, shiprocketRequest } from "./shiprocket.client";

type Action = "AWB" | "PICKUP" | "LABEL" | "MANIFEST";
type Courier = { id: number; name: string; rate: number | null; etd: string | null };
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const positiveId = (value: unknown) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid provider ID");
  return id;
};
const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : null;
const httpsUrl = (v: unknown) => {
  const url = new URL(String(v));
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid provider document URL");
  return url.href;
};
export const parseCourierQuotes = (result: unknown): Courier[] => {
  const list = object(object(result).data).available_courier_companies;
  if (!Array.isArray(list)) throw new Error("Shiprocket returned no valid courier quote response.");
  return list.flatMap(raw => {
    const c = object(raw);
    const id = Number(c.courier_company_id);
    const name = text(c.courier_name);
    const rate = c.rate == null || c.rate === "" ? NaN : Number(c.rate);
    if (!Number.isSafeInteger(id) || id <= 0 || !name || Number(c.blocked) === 1) return [];
    return [{ id, name, rate: Number.isFinite(rate) && rate >= 0 ? rate : null, etd: text(c.etd) }];
  });
};

export const quotePackedShipment = async (id: string) => {
  const s = await prisma.shipment.findUnique({ where: { id }, include: { order: true } });
  if (!s || s.provider !== "SHIPROCKET") throw notFound("Shiprocket shipment not found");
  const pincode = object(s.order.shippingAddress).pincode;
  if (typeof pincode !== "string" || !/^\d{6}$/.test(pincode) || !s.packageVerifiedAt ||
      !s.weightGrams || !s.lengthCm || !s.widthCm || !s.heightCm) throw badRequest("Confirm the packed parcel and delivery PIN before quoting.");
  return parseCourierQuotes(await checkShiprocketServiceability({
    deliveryPincode: pincode, cod: s.order.paymentMode === "COD", weightKg: s.weightGrams / 1000,
    lengthCm: s.lengthCm.toNumber(), breadthCm: s.widthCm.toNumber(), heightCm: s.heightCm.toNumber(),
  }));
};

/** Only confirmed provider results produce fulfilment metadata. No automatic
 * POST retries; an ambiguous write is locked for manual provider reconciliation.
 */
export const runShiprocketAction = async (id: string, action: Action, actorId: string, courierId?: number) => {
  if (env.SHIPROCKET_ENABLED !== "true") throw badRequest("Shiprocket is disabled.");
  // Verify chosen courier against a fresh provider quote before spending wallet funds.
  if (action === "AWB") {
    const choices = await quotePackedShipment(id);
    if (!choices.some(c => c.id === courierId && c.rate !== null)) throw badRequest("Select a currently serviceable courier with a valid rate.");
  }
  const reserved = await prisma.$transaction(async tx => {
    const found = await tx.shipment.findUnique({ where: { id }, select: { orderId: true } });
    if (!found) throw notFound("Shipment not found");
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${found.orderId} FOR UPDATE`;
    const s = await tx.shipment.findUniqueOrThrow({ where: { id }, include: { order: true } });
    if (s.provider !== "SHIPROCKET" || s.shiprocketCreateStatus !== "CREATED" || !s.shiprocketShipmentId) throw badRequest("Create the Shiprocket order first.");
    if (["IN_PROGRESS","UNKNOWN"].includes(s.shiprocketActionStatus ?? "")) throw conflict("SHIPROCKET_ACTION_RECONCILIATION_REQUIRED", "A previous action needs reconciliation in Shiprocket. Do not retry.");
    if (!["CONFIRMED", "PROCESSING"].includes(s.order.status) ||
        s.order.paymentStatus !== (s.order.paymentMode === "COD" ? "COD_PENDING" : "PAID")) throw badRequest("Order is not eligible for fulfilment.");
    if (s.order.paymentMode === "COD" && (env.SHIPROCKET_PARTIAL_COD_ENABLED !== "true" || env.COD_ALLOW_DISPATCH_UNPAID !== "true")) throw badRequest("Partial COD dispatch is disabled.");
    if (action === "AWB" && s.shiprocketAwbCode) throw badRequest("An AWB is already assigned.");
    if (action !== "AWB" && !s.shiprocketAwbCode) throw badRequest("Assign an AWB first.");
    if (action === "PICKUP" && (s.shiprocketPickupRequestedAt || s.shiprocketPickupScheduledAt)) throw badRequest("Pickup is already booked.");
    if (action === "LABEL" && s.shiprocketLabelUrl) throw badRequest("Label already exists.");
    if (action === "MANIFEST" && (!(s.shiprocketPickupRequestedAt || s.shiprocketPickupScheduledAt) || s.shiprocketManifestUrl)) throw badRequest("Request pickup first, or use the existing manifest.");
    const remoteId = positiveId(s.shiprocketShipmentId);
    await tx.shipment.update({ where: { id }, data: { shiprocketAction: action, shiprocketActionStatus: "IN_PROGRESS", shiprocketActionError: null } });
    await tx.auditLog.create({ data: { actorId, action: "SHIPROCKET_" + action + "_STARTED", entity: "Shipment", entityId: id } });
    return { remoteId };
  });

  try {
    const post = (endpoint: string, body: object) => shiprocketRequest<unknown>(endpoint, { method: "POST", body: JSON.stringify(body) }).then(object);
    let data: Prisma.ShipmentUpdateInput = {};
    if (action === "AWB") {
      const result = await post("/courier/assign/awb", { shipment_id: reserved.remoteId, courier_id: courierId, is_return: 0 });
      const details = object(object(result.response).data);
      const awb = text(details.awb_code);
      if (Number(result.awb_assign_status) !== 1 || !awb || positiveId(details.shipment_id) !== reserved.remoteId || positiveId(details.courier_company_id) !== courierId) throw new Error("AWB assignment was not confirmed.");
      const autoPickup = text(details.pickup_scheduled_date);
      const autoPickupAt = autoPickup && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(autoPickup) ? new Date(autoPickup.replace(" ", "T") + "+05:30") : null;
      data = { ...(autoPickup ? { shiprocketPickupRequestedAt: new Date(), shiprocketPickupScheduledAt: autoPickupAt && !isNaN(autoPickupAt.getTime()) ? autoPickupAt : null } : {}), shiprocketAwbCode: awb, trackingNumber: awb, shiprocketCourierId: courierId, shiprocketCourierName: text(details.courier_name), carrier: text(details.courier_name) };
    } else if (action === "PICKUP") {
      const result = await post("/courier/generate/pickup", { shipment_id: [reserved.remoteId] });
      if (Number(result.pickup_status) !== 1) throw new Error("Pickup booking was not confirmed.");
      const details = object(result.response);
      // Provider returns local India time. Keep the confirmed booking timestamp
      // if a scheduled date is missing; never mark the order as shipped here.
      const date = text(details.pickup_scheduled_date);
      const parsed = date && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(date) ? new Date(date.replace(" ", "T") + "+05:30") : null;
      data = { shiprocketPickupRequestedAt: new Date(), shiprocketPickupScheduledAt: parsed && !isNaN(parsed.getTime()) ? parsed : null, shiprocketPickupId: text(details.pickup_token_number) };
    } else if (action === "LABEL") {
      const result = await post("/courier/generate/label", { shipment_id: [reserved.remoteId] });
      if (Number(result.label_created) !== 1) throw new Error("Label generation was not confirmed.");
      data = { shiprocketLabelUrl: httpsUrl(result.label_url) };
    } else {
      const result = await post("/manifests/generate", { shipment_id: [reserved.remoteId] });
      if (Number(result.status) !== 1 || (Array.isArray(result.check_ids) && result.check_ids.length)) throw new Error("Manifest generation was not confirmed.");
      data = { shiprocketManifestUrl: httpsUrl(result.manifest_url) };
    }

    return await prisma.$transaction(async tx => {
      const shipment = await tx.shipment.update({ where: { id }, data: { ...data, shiprocketActionStatus: "SUCCEEDED", shiprocketActionError: null } });
      await tx.auditLog.create({ data: { actorId, action: "SHIPROCKET_" + action + "_SUCCEEDED", entity: "Shipment", entityId: id } });
      return shipment;
    });
  } catch {
    await prisma.shipment.updateMany({
      where: { id, shiprocketAction: action, shiprocketActionStatus: "IN_PROGRESS" },
      data: { shiprocketActionStatus: "UNKNOWN", shiprocketActionError: "Provider result not confirmed. Review the shipment in Shiprocket before taking further action." },
    });
    throw conflict("SHIPROCKET_ACTION_OUTCOME_UNKNOWN", "Provider outcome was not confirmed. Verify in Shiprocket before any retry.");
  }
};
