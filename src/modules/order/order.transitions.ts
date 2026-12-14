import { OrderStatus } from "@prisma/client";

const ALLOWED_ORDER_TRANSITIONS: Record<
  OrderStatus,
  readonly OrderStatus[]
> = {
  PENDING_PAYMENT: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: ["RETURNED"],
  CANCELLED: [],
  RETURNED: [],
};

export const canTransitionOrderStatus = (
  from: OrderStatus,
  to: OrderStatus,
): boolean => {
  return ALLOWED_ORDER_TRANSITIONS[from].includes(to);
};