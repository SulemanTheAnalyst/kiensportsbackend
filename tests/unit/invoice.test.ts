import { describe, expect, it } from "vitest";
import { buildInvoice, financialYear, inclusiveTax, invoiceNumber, snapshotHash } from "../../src/modules/invoice/invoice.service";

// Deliberately fictional tax configuration; not a recommendation for KIEN's actual rate.
const settings = {
  general: {
    registeredCompanyName: "Example Seller Private Limited",
    businessAddress: "Example address, Bihar",
    taxRegistration: "10ABCDE1234F1Z5",
    websiteUrl: "https://example.com", supportEmail: "", supportPhone: "",
  },
  shippingReturns: { returnWindowDays: 7, returnEligibilityRules: "" },
  orders: { cancellationPolicyNote: "" },
} as Parameters<typeof buildInvoice>[1];
const classification = { hsnCode: "1234", gstRateBps: 1800 };
const input = { confirmed: true as const, items: [{ itemId: "item", ...classification }] };
const order = {
  status: "CONFIRMED", paymentStatus: "PAID", paymentMode: "PREPAID",
  totalPaise: 169900, taxPaise: 0, codChargePaise: 0, shippingPaise: 0,
  subtotalPaise: 169900, discountPaise: 0, orderNumber: "TEST-ORDER",
  createdAt: new Date("2027-01-02T06:00:00Z"), placedAt: null,
  shippingAddress: { firstName: "Example", lastName: "Buyer", line1: "Example address", city: "Patna", state: "Bihar", pincode: "800001" },
  items: [{ id: "item", productName: "Example bag", sku: "TEST", colorName: "Blue", size: null, quantity: 1, unitPricePaise: 169900, lineTotalPaise: 169900, discountPaise: 0 }],
  payments: [{ status: "CAPTURED", webhookVerifiedAt: new Date(), purpose: "ORDER_PAYMENT", amountPaise: 169900 }],
  codCollection: null,
} as unknown as Parameters<typeof buildInvoice>[0];

describe("immutable B2C GST invoices", () => {
  it("keeps the original inclusive total and reconciles tax to paise", () => {
    const tax = inclusiveTax(169900, 1800, true);
    expect(tax.taxablePaise + tax.taxPaise).toBe(169900);
    expect(tax.cgstPaise + tax.sgstPaise).toBe(tax.taxPaise);
    expect(tax.igstPaise).toBe(0);
    const s = buildInvoice(order, settings, input);
    expect(s.totalPaise).toBe(169900);
    expect(s.payment).toMatchObject({ onlinePaise: 169900, duePaise: 0 });
    expect(snapshotHash(s)).toBe(snapshotHash(buildInvoice(order, settings, input)));
  });
  it("uses IGST on an inter-state delivery", () => {
    const s = buildInvoice({ ...order, shippingAddress: { ...(order.shippingAddress as object), state: "West Bengal" } }, settings, input);
    expect(s.igstPaise).toBe(s.taxPaise);
    expect(s.cgstPaise + s.sgstPaise).toBe(0);
    expect(s.placeOfSupply.stateCode).toBe("19");
  });
  it("includes COD charge and separates verified advance from collectible balance", () => {
    const cod = { ...order, paymentMode: "COD" as const, paymentStatus: "COD_PENDING" as const,
      totalPaise: 179900, codChargePaise: 10000, codDepositPaise: 20000, codBalancePaise: 159900,
      payments: [{ ...order.payments[0], purpose: "COD_DEPOSIT" as const, amountPaise: 20000 }] };
    const s = buildInvoice(cod, settings, { ...input, codCharge: classification });
    expect(s.totalPaise).toBe(179900);
    expect(s.payment).toMatchObject({ onlinePaise: 20000, duePaise: 159900 });
    expect(s.lines).toHaveLength(2);
    expect(() => buildInvoice(cod, settings, input)).toThrow(/GST rate/);
    expect(() => buildInvoice({ ...cod, payments: [] }, settings, { ...input, codCharge: classification })).toThrow(/payment records/);
  });
  it("rejects unverified, refunded and unconfigured orders", () => {
    expect(() => buildInvoice({ ...order, payments: [] }, settings, input)).toThrow();
    expect(() => buildInvoice({ ...order, paymentStatus: "REFUNDED" }, settings, input)).toThrow();
    expect(() => buildInvoice(order, { ...settings, general: { ...settings.general, taxRegistration: "" } }, input)).toThrow(/GSTIN/);
  });
  it("uses the India financial-year boundary and a <=16 character serial", () => {
    expect(financialYear(new Date("2027-03-31T18:29:59Z"))).toBe("2627");
    expect(financialYear(new Date("2027-03-31T18:30:00Z"))).toBe("2728");
    expect(invoiceNumber("2627", 1)).toBe("KIEN/2627/00001");
    expect(invoiceNumber("2627", 99999).length).toBeLessThanOrEqual(16);
  });
});
