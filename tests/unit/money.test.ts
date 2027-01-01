import { describe, expect, it } from "vitest";
import {
  rupeesToPaise,
  paiseToRupees,
  shippingPaise,
  computeTotals,
  FREE_SHIPPING_THRESHOLD_PAISE,
} from "../../src/lib/money";

describe("money", () => {
  it("converts rupees to paise", () => {
    expect(rupeesToPaise(4999)).toBe(499900);
    expect(rupeesToPaise(0)).toBe(0);
  });

  it("rejects non-integer rupee amounts", () => {
    expect(() => rupeesToPaise(49.99)).toThrow();
  });

  it("converts paise back to rupees without losing precision", () => {
    expect(paiseToRupees(499900)).toBe(4999);
    expect(paiseToRupees(9950)).toBe(99.5);
  });

  it("round-trips frontend prices exactly", () => {
    for (const price of [1999, 3499, 4999]) {
      expect(paiseToRupees(rupeesToPaise(price))).toBe(price);
    }
  });
});

describe("shipping rules (free shipping on all orders)", () => {
  it("applies free shipping below the previous threshold", () => {
    expect(shippingPaise(199899)).toBe(0);
  });

  it("applies free shipping at and above the previous threshold", () => {
    expect(shippingPaise(FREE_SHIPPING_THRESHOLD_PAISE)).toBe(0);
    expect(shippingPaise(499900)).toBe(0);
  });
});

describe("computeTotals", () => {
  it("sums line items and applies the shipping rule", () => {
    const totals = computeTotals([
      { unitPricePaise: 499900, quantity: 1 },
      { unitPricePaise: 199900, quantity: 2 },
    ]);
    // Subtotal is above Rs 1999, so shipping is free.
    expect(totals.subtotalPaise).toBe(899700);
    expect(totals.shippingPaise).toBe(0);
    expect(totals.totalPaise).toBe(899700);
  });

  it("keeps shipping free when subtotal is below the previous threshold", () => {
    const totals = computeTotals([{ unitPricePaise: 179900, quantity: 1 }]);
    expect(totals.shippingPaise).toBe(0);
    expect(totals.totalPaise).toBe(179900);
  });
});

describe("computeTotals", () => {
  it("sums line items and applies the shipping rule", () => {
    const totals = computeTotals([
      { unitPricePaise: 499900, quantity: 1 },
      { unitPricePaise: 199900, quantity: 2 },
    ]);
    // subtotal 899700 >= 2000 -> free shipping
    expect(totals.subtotalPaise).toBe(899700);
    expect(totals.shippingPaise).toBe(0);
    expect(totals.totalPaise).toBe(899700);
  });

  it("keeps shipping free when subtotal is below the previous threshold", () => {
    const totals = computeTotals([{ unitPricePaise: 179900, quantity: 1 }]);
    expect(totals.shippingPaise).toBe(0);
    expect(totals.totalPaise).toBe(179900);
  });
});
