import { Router } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { requireAuth, requireRole } from "../../middleware/auth";
import { badRequest, notFound } from "../../lib/errors";
import { getSettings } from "../settings/settings.service";
import { buildInvoice, financialYear, invoiceNumber, invoiceOrderInclude, invoiceRequest, snapshotHash } from "./invoice.service";

export const adminInvoiceRouter = Router();
adminInvoiceRouter.use(requireAuth, requireRole("ADMIN"));

adminInvoiceRouter.post("/orders/:orderNumber/invoice/preview", async (req, res) => {
  const input = invoiceRequest.safeParse(req.body);
  if (!input.success) throw badRequest("Provide verified HSN/SAC, GST rates and confirmation.");
  const order = await prisma.order.findUnique({ where: { orderNumber: String(req.params.orderNumber) }, include: invoiceOrderInclude });
  if (!order) throw notFound("Order not found.");
  if (order.taxInvoice) throw badRequest("This order already has an issued invoice. Reprint that invoice instead.");
  const snapshot = buildInvoice(order, await getSettings(), input.data);
  res.json({ data: { snapshot, previewHash: snapshotHash(snapshot) } });
});

adminInvoiceRouter.post("/orders/:orderNumber/invoice", async (req, res) => {
  const input = invoiceRequest.safeParse(req.body);
  if (!input.success || !input.data.previewHash) throw badRequest("Preview and confirm the invoice first.");
  const settings = await getSettings();
  const orderNumber = String(req.params.orderNumber);
  const invoice = await prisma.$transaction(async tx => {
    // Lock the order, check for an existing immutable invoice, then serialize
    // the financial-year numbering across concurrent orders.
    await tx.$queryRaw`SELECT id FROM "Order" WHERE "orderNumber" = ${orderNumber} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { orderNumber }, include: invoiceOrderInclude });
    if (!order) throw notFound("Order not found.");
    if (order.taxInvoice) return order.taxInvoice;
    const snapshot = buildInvoice(order, settings, input.data);
    if (snapshotHash(snapshot) !== input.data.previewHash)
      throw badRequest("Order or settings changed. Preview again before issuing.");
    const issuedAt = new Date();
    const fy = financialYear(issuedAt);
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${"kien-tax-invoice:" + fy}))::text`;
    const last = await tx.taxInvoice.findFirst({
      where: { financialYear: fy }, orderBy: { sequence: "desc" }, select: { sequence: true },
    });
    if (!last && input.data.firstSequence === undefined)
      throw badRequest("Confirm the first unused number for the KIEN financial-year invoice series.");
    const sequence = last ? last.sequence + 1 : input.data.firstSequence!;
    return tx.taxInvoice.create({
      data: { orderId: order.id, invoiceNumber: invoiceNumber(fy, sequence),
        financialYear: fy, sequence, issuedAt, issuedBy: req.user!.sub,
        snapshot: snapshot as Prisma.InputJsonValue },
    });
  });
  res.json({ data: invoice });
});
