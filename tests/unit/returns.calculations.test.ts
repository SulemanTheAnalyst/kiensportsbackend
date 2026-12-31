import { describe, expect, it } from "vitest";
import {
  calculateReturnRefundPaise,
  getReservedReturnQuantity,
} from "../../src/modules/returns/returns.calculations";

describe("return quantity reservations", () => {
  it("reserves quantities for active and completed requests, but not rejected requests", () => {
    expect(
      getReservedReturnQuantity([
        { quantity: 1, status: "REQUESTED" },
        { quantity: 2, status: "REFUND_PENDING" },
        { quantity: 1, status: "COMPLETED" },
        { quantity: 3, status: "REJECTED" },
      ]),
    ).toBe(4);
  });

  it("calculates a full-line refund after the item coupon discount", () => {
    expect(
      calculateReturnRefundPaise({
        lineTotalPaise: 300000,
        discountPaise: 30000,
        orderedQuantity: 3,
        previouslyReservedQuantity: 0,
        requestedQuantity: 3,
      }),
    ).toBe(270000);
  });

  it("allocates partial unit refunds in paise and sums exactly to the net line value", () => {
    const common = {
      lineTotalPaise: 10000,
      discountPaise: 1000,
      orderedQuantity: 3,
    };

    const first = calculateReturnRefundPaise({
      ...common,
      previouslyReservedQuantity: 0,
      requestedQuantity: 1,
    });
    const second = calculateReturnRefundPaise({
      ...common,
      previouslyReservedQuantity: 1,
      requestedQuantity: 1,
    });
    const third = calculateReturnRefundPaise({
      ...common,
      previouslyReservedQuantity: 2,
      requestedQuantity: 1,
    });

    expect([first, second, third]).toEqual([3000, 3000, 3000]);
    expect(first + second + third).toBe(9000);
  });

  it("distributes indivisible paise without losing the line total", () => {
    const common = {
      lineTotalPaise: 10001,
      discountPaise: 0,
      orderedQuantity: 3,
    };
    const pieces = [0, 1, 2].map((previouslyReservedQuantity) =>
      calculateReturnRefundPaise({
        ...common,
        previouslyReservedQuantity,
        requestedQuantity: 1,
      }),
    );

    expect(pieces.reduce((sum, value) => sum + value, 0)).toBe(10001);
  });

  it("does not over-refund when an earlier reservation was rejected", () => {
    expect(calculateReturnRefundPaise({
      lineTotalPaise: 100, orderedQuantity: 3, previouslyReservedQuantity: 2,
      requestedQuantity: 1, previouslyReservedRefundPaise: 67,
    })).toBe(33);
  });

  it("rejects a request that exceeds the remaining quantity", () => {
    expect(() =>
      calculateReturnRefundPaise({
        lineTotalPaise: 10000,
        orderedQuantity: 2,
        previouslyReservedQuantity: 1,
        requestedQuantity: 2,
      }),
    ).toThrow("Return quantity exceeds the remaining purchased quantity");
  });

  it("rejects invalid discounts and zero quantities", () => {
    expect(() =>
      calculateReturnRefundPaise({
        lineTotalPaise: 10000,
        discountPaise: 10001,
        orderedQuantity: 1,
        previouslyReservedQuantity: 0,
        requestedQuantity: 1,
      }),
    ).toThrow("Item discount cannot exceed the line total");

    expect(() =>
      calculateReturnRefundPaise({
        lineTotalPaise: 10000,
        orderedQuantity: 1,
        previouslyReservedQuantity: 0,
        requestedQuantity: 0,
      }),
    ).toThrow("Requested quantity must be greater than zero");
  });
});
