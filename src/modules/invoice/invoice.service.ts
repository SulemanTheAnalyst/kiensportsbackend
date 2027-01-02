import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { badRequest } from "../../lib/errors";
import type { BusinessSettings } from "../settings/settings.service";

const states: Record<string, string> = {
  "01":"Jammu and Kashmir", "02":"Himachal Pradesh", "03":"Punjab", "04":"Chandigarh",
  "05":"Uttarakhand", "06":"Haryana", "07":"Delhi", "08":"Rajasthan", "09":"Uttar Pradesh",
  "10":"Bihar", "11":"Sikkim", "12":"Arunachal Pradesh", "13":"Nagaland", "14":"Manipur",
  "15":"Mizoram", "16":"Tripura", "17":"Meghalaya", "18":"Assam", "19":"West Bengal",
  "20":"Jharkhand", "21":"Odisha", "22":"Chhattisgarh", "23":"Madhya Pradesh", "24":"Gujarat",
  "26":"Dadra and Nagar Haveli and Daman and Diu", "27":"Maharashtra", "29":"Karnataka", "30":"Goa",
  "31":"Lakshadweep", "32":"Kerala", "33":"Tamil Nadu", "34":"Puducherry",
  "35":"Andaman and Nicobar Islands", "36":"Telangana", "37":"Andhra Pradesh", "38":"Ladakh",
};
const normalize = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z]/g, "");
const aliases: Record<string, string> = {
  orissa: "21", pondicherry: "34", newdelhi: "07", nctofdelhi: "07",
  uttaranchal: "05", dadraandnagarhaveli: "26", damananddiu: "26", jammukashmir: "01",
};
export function stateCode(value: string) {
  const key = normalize(value);
  return Object.keys(states).find(code => normalize(states[code]) === key) ?? aliases[key];
}
export const taxClassification = z.object({
  hsnCode: z.string().trim().regex(/^(?:\d{4}|\d{6}|\d{8})$/),
  gstRateBps: z.number().int().min(1).max(10000),
});
export const invoiceRequest = z.object({
  items: z.array(taxClassification.extend({ itemId: z.string().min(1).max(100) })).min(1).max(200),
  shipping: taxClassification.optional(),
  codCharge: taxClassification.optional(),
  // Explicit acknowledgement: only domestic taxable B2C supplies, inclusive
  // pricing, no cess/reverse charge, no prior invoice or separate billing address.
  confirmed: z.literal(true),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  firstSequence: z.number().int().min(1).max(99999).optional(),
});
export type InvoiceRequest = z.infer<typeof invoiceRequest>;
export const invoiceOrderInclude = {
  items: true, payments: true, codCollection: true, taxInvoice: true,
} satisfies Prisma.OrderInclude;
type InvoiceOrder = Prisma.OrderGetPayload<{ include: typeof invoiceOrderInclude }>;

export function inclusiveTax(grossPaise: number, gstRateBps: number, intraState: boolean, unionTerritory = false) {
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0 ||
      !Number.isSafeInteger(gstRateBps) || gstRateBps < 1 || gstRateBps > 10000) {
    throw badRequest("Invalid taxable amount or GST rate.");
  }
  const taxablePaise = Math.round(grossPaise * 10000 / (10000 + gstRateBps));
  const taxPaise = grossPaise - taxablePaise;
  const cgstPaise = intraState ? Math.round(taxPaise / 2) : 0;
  const localPaise = intraState ? taxPaise - cgstPaise : 0;
  return {
    taxablePaise, taxPaise, cgstPaise,
    sgstPaise: unionTerritory ? 0 : localPaise,
    utgstPaise: unionTerritory ? localPaise : 0,
    igstPaise: intraState ? 0 : taxPaise,
  };
}

export function financialYear(at: Date) {
  const india = new Date(at.getTime() + 330 * 60 * 1000);
  const year = india.getUTCFullYear() - (india.getUTCMonth() < 3 ? 1 : 0);
  return String(year).slice(-2) + String(year + 1).slice(-2);
}
export function invoiceNumber(fy: string, sequence: number) {
  if (!/^\d{4}$/.test(fy) || !Number.isInteger(sequence) || sequence < 1 || sequence > 99999)
    throw badRequest("Invoice series is exhausted or invalid.");
  return `KIEN/${fy}/${String(sequence).padStart(5, "0")}`;
}

export function buildInvoice(order: InvoiceOrder, settings: BusinessSettings, input: InvoiceRequest) {
  if (!["CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED"].includes(order.status) ||
      !["PAID", "COD_PENDING"].includes(order.paymentStatus))
    throw badRequest("Only verified, active orders can be invoiced.");
  if (order.taxPaise !== 0) throw badRequest("An order with separately charged tax requires accounting review.");
  const seller = settings.general;
  const gstin = seller.taxRegistration.trim().toUpperCase();
  const sellerCode = gstin.slice(0, 2);
  if (!seller.registeredCompanyName.trim() || !seller.businessAddress.trim() ||
      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin) || !states[sellerCode])
    throw badRequest("Configure the verified registered company name, full registered address and GSTIN in Settings > General.");
  const raw = order.shippingAddress as Record<string, unknown>;
  const field = (key: string) => typeof raw?.[key] === "string" ? (raw[key] as string).trim() : "";
  const buyer = { firstName: field("firstName"), lastName: field("lastName"),
    line1: field("line1"), line2: field("line2"), city: field("city"),
    state: field("state"), pincode: field("pincode"), phone: field("phone") };
  const buyerCode = stateCode(buyer.state);
  if (!buyerCode || !buyer.firstName || !buyer.line1 || !buyer.city || !/^\d{6}$/.test(buyer.pincode))
    throw badRequest("The order needs a valid domestic delivery address and recognised state.");
  const cod = order.paymentMode === "COD";
  const onlinePaise = order.payments.filter(p =>
    p.status === "CAPTURED" && p.webhookVerifiedAt &&
    p.purpose === (cod ? "COD_DEPOSIT" : "ORDER_PAYMENT"))
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const collectedPaise = cod ? order.codCollection?.amountPaise ?? 0 : 0;
  const duePaise = order.totalPaise - onlinePaise - collectedPaise;
  if (order.totalPaise <= 0 || duePaise < 0 ||
      (!cod && (order.paymentStatus !== "PAID" || onlinePaise !== order.totalPaise || order.codChargePaise !== 0)) ||
      (cod && (onlinePaise <= 0 || onlinePaise !== order.codDepositPaise ||
        order.codDepositPaise + order.codBalancePaise !== order.totalPaise ||
        (order.paymentStatus === "COD_PENDING" && (collectedPaise !== 0 || duePaise !== order.codBalancePaise)) ||
        (order.paymentStatus === "PAID" && (collectedPaise !== order.codBalancePaise || duePaise !== 0)))))
    throw badRequest("The verified payment records and order total do not reconcile.");
  if (input.items.length !== order.items.length || new Set(input.items.map(i => i.itemId)).size !== order.items.length)
    throw badRequest("Provide one verified HSN and GST rate for every order item.");
  const intra = sellerCode === buyerCode;
  const unionTerritory = ["04","26","31","35","38"].includes(sellerCode);
  const lines = [...order.items].sort((a,b) => a.id.localeCompare(b.id)).map(item => {
    const classification = input.items.find(i => i.itemId === item.id);
    if (!classification) throw badRequest("Missing product GST classification.");
    if (item.discountPaise === null && order.discountPaise > 0)
      throw badRequest("Historical coupon allocation is unavailable; review the invoice with accounting.");
    const discountPaise = item.discountPaise ?? 0;
    if (discountPaise < 0 || discountPaise > item.lineTotalPaise ||
        item.unitPricePaise * item.quantity !== item.lineTotalPaise)
      throw badRequest("Order line amounts do not reconcile.");
    const grossPaise = item.lineTotalPaise - discountPaise;
    return { name: item.productName, sku: item.sku, variant: [item.colorName, item.size].filter(Boolean).join(" / "),
      quantity: item.quantity, uqc: "NOS", unitPricePaise: item.unitPricePaise, discountPaise, grossPaise,
      hsnCode: classification.hsnCode, gstRateBps: classification.gstRateBps,
      ...inclusiveTax(grossPaise, classification.gstRateBps, intra, unionTerritory) };
  });
  if (order.items.reduce((sum, i) => sum + i.lineTotalPaise, 0) !== order.subtotalPaise ||
      lines.reduce((sum, i) => sum + i.discountPaise, 0) !== order.discountPaise)
    throw badRequest("The saved merchandise subtotal and discount do not reconcile.");
  for (const [name, amount, classification] of [
    ["Shipping charges", order.shippingPaise, input.shipping],
    ["COD charges", order.codChargePaise, input.codCharge],
  ] as const) {
    if (!amount) continue;
    if (!classification) throw badRequest(`Provide the accountant-approved HSN/SAC and GST rate for ${name}.`);
    lines.push({ name, sku: "", variant: "", quantity: 1, uqc: "NA", unitPricePaise: amount,
      discountPaise: 0, grossPaise: amount, hsnCode: classification.hsnCode, gstRateBps: classification.gstRateBps,
      ...inclusiveTax(amount, classification.gstRateBps, intra, unionTerritory) });
  }
  const total = lines.reduce((sum, line) => sum + line.grossPaise, 0);
  if (total !== order.totalPaise) throw badRequest("Invoice line totals do not match the original order.");
  const sums = { taxablePaise: 0, taxPaise: 0, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0 };
  for (const line of lines) for (const key of Object.keys(sums) as Array<keyof typeof sums>) sums[key] += line[key];
  return {
    version: 1,
    seller: { name: seller.registeredCompanyName, address: seller.businessAddress, gstin,
      stateCode: sellerCode, state: states[sellerCode], website: seller.websiteUrl || "https://kiensports.com",
      supportEmail: seller.supportEmail, supportPhone: seller.supportPhone },
    buyer: { ...buyer, state: states[buyerCode], stateCode: buyerCode },
    placeOfSupply: { state: states[buyerCode], stateCode: buyerCode },
    reverseCharge: false,
    orderNumber: order.orderNumber, orderDate: (order.placedAt ?? order.createdAt).toISOString(),
    lines, ...sums, subtotalPaise: order.subtotalPaise, discountPaise: order.discountPaise,
    shippingPaise: order.shippingPaise, codChargePaise: order.codChargePaise, totalPaise: total,
    payment: { mode: order.paymentMode, onlinePaise, collectedPaise, duePaise, status: order.paymentStatus },
    returns: { windowDays: settings.shippingReturns.returnWindowDays,
      eligibility: settings.shippingReturns.returnEligibilityRules, cancellation: settings.orders.cancellationPolicyNote },
  };
}
export function snapshotHash(snapshot: ReturnType<typeof buildInvoice>) {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
