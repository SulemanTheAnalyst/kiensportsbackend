/**
 * Pure return/refund calculations. All monetary values are integer paise.
 */

export const QUANTITY_RESERVING_RETURN_STATUSES = [
  "REQUESTED",
  "APPROVED",
  "RECEIVED",
  "INSPECTED",
  "REFUND_PENDING",
  "COMPLETED",
] as const;

export interface ReturnQuantityReservation {
  quantity: number;
  status: string;
}

function assertSafeNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
}

/** Sum quantities held by requests that still consume purchased stock. */
export function getReservedReturnQuantity(
  requests: ReturnQuantityReservation[],
): number {
  let total = 0;

  for (const request of requests) {
    if (
      QUANTITY_RESERVING_RETURN_STATUSES.includes(
        request.status as (typeof QUANTITY_RESERVING_RETURN_STATUSES)[number],
      )
    ) {
      assertSafeNonNegativeInteger(request.quantity, "Return quantity");
      total += request.quantity;
      if (!Number.isSafeInteger(total)) {
        throw new Error(
          "Reserved return quantity exceeds the safe integer range",
        );
      }
    }
  }

  return total;
}

/**
 * Allocate the discounted refundable line value across units without losing
 * paise to rounding. A request receives the difference between the cumulative
 * allocation before and after its quantity. Across all units, the allocations
 * add up exactly to lineTotalPaise - discountPaise.
 */
export function calculateReturnRefundPaise(args: {
  lineTotalPaise: number;
  discountPaise?: number | null;
  orderedQuantity: number;
  previouslyReservedQuantity: number;
  requestedQuantity: number;
  previouslyReservedRefundPaise?: number;
}): number {
  const {
    lineTotalPaise,
    discountPaise = 0,
    orderedQuantity,
    previouslyReservedQuantity,
    requestedQuantity,
  } = args;

  const effectiveDiscountPaise = discountPaise ?? 0;

  assertSafeNonNegativeInteger(lineTotalPaise, "Line total");
  assertSafeNonNegativeInteger(effectiveDiscountPaise, "Item discount");
  assertSafeNonNegativeInteger(orderedQuantity, "Ordered quantity");
  assertSafeNonNegativeInteger(
    previouslyReservedQuantity,
    "Previously reserved quantity",
  );
  assertSafeNonNegativeInteger(requestedQuantity, "Requested quantity");

  if (orderedQuantity <= 0) {
    throw new Error("Ordered quantity must be greater than zero");
  }
  if (effectiveDiscountPaise > lineTotalPaise) {
    throw new Error("Item discount cannot exceed the line total");
  }
  if (requestedQuantity <= 0) {
    throw new Error("Requested quantity must be greater than zero");
  }
  if (previouslyReservedQuantity + requestedQuantity > orderedQuantity) {
    throw new Error("Return quantity exceeds the remaining purchased quantity");
  }

  const refundableLinePaise = lineTotalPaise - effectiveDiscountPaise;
  const before =
    (BigInt(refundableLinePaise) * BigInt(previouslyReservedQuantity)) /
    BigInt(orderedQuantity);
  const after =
    (BigInt(refundableLinePaise) *
      BigInt(previouslyReservedQuantity + requestedQuantity)) /
    BigInt(orderedQuantity);
  // Rejected earlier requests can leave a rounding gap in the surviving
  // allocations. Subtract the actual reserved amount to avoid over-refunding.
  const previous = args.previouslyReservedRefundPaise ?? Number(before);
  assertSafeNonNegativeInteger(previous, "Previously reserved refund");
  const refund = Math.max(0, Number(after) - previous);

  if (!Number.isSafeInteger(refund) || refund < 0) {
    throw new Error("Calculated refund is outside the safe integer range");
  }

  return refund;
}
