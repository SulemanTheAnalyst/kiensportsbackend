import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PaymentMode,
  PaymentPurpose,
  Prisma,
} from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { notFound, forbidden, ApiError, badRequest } from "../../lib/errors";
import { computeTotals, paiseToRupees, rupeesToPaise } from "../../lib/money";
import { env } from "../../config/env";
import {
  flushOutbox,
  recordBusinessEventInTx,
  orderNotificationPayload,
} from "../notifications/notifications";
import { generateOrderNumber } from "../../lib/ids";
import { getOrCreateCart } from "../cart/cart.session";
import { validateCartForCheckout } from "../cart/cart.service";
import type { Request } from "express";
import { paymentService } from "../payment/payment.service";
import { notifyOrderConfirmed } from "../email/order.emails";
import {
  getCodBounds,
  getSettings,
  getShippingRule,
} from "../settings/settings.service";
import {
  allocateCouponDiscount,
  checkCustomerEligibility,
  evaluateLoadedCoupon,
  findCouponByCode,
  redeemCouponInTx,
  releaseCouponRedemptionInTx,
} from "../coupon/coupon.service";
import { checkCheckoutServiceability } from "../shipping/checkout.serviceability";
import { canTransitionOrderStatus } from "./order.transitions";

const orderInclude = {
  items: true,
  payments: true,
  shipments: true,
  statusEvents: { orderBy: { createdAt: "asc" as const } },
} satisfies Prisma.OrderInclude;

export interface AddressInput {
  firstName: string;
  lastName: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
}

// Transactional order creation:
// 1. lock inventory rows FOR UPDATE
// 2. re-resolve prices server-side, validate stock
// 3. reserve inventory, create immutable order + items + payment record
// 4. create the provider payment session
export const createOrder = async (
  req: Request,
  input: {
    email: string;
    address: AddressInput;
    paymentMode: PaymentMode;
    method: PaymentMethod;
    couponCode?: string | null;
  },
) => {
  const cart = await getOrCreateCart(req);
  if (cart.items.length === 0)
    throw new ApiError(400, "CART_EMPTY", "Your bag is empty");

  await validateCartForCheckout(cart);
  const availability = await checkCheckoutServiceability(cart, input.address.pincode, input.paymentMode === "COD");
  if (availability.checked && !availability.serviceable) throw badRequest("Delivery is not available for this PIN code and payment method.");

  const email = input.email.toLowerCase();
  // Shipping rule + COD bounds are read BEFORE the transaction (no long-held
  // locks over config reads). The backend owns every value: prices come from
  // the database, discounts from the coupon engine - never from the client.
  const shippingRule = await getShippingRule();
  const codBounds = await getCodBounds(env.COD_MAX_ORDER_VALUE_RUPEES);
  const { checkout: checkoutSettings } = await getSettings();

  // Optional coupon: resolve + pre-evaluate outside the transaction, then
  // RE-VALIDATE under the coupon row lock inside it (see below) so concurrent
  // checkouts can never exceed usage limits.
  let couponRow: Awaited<ReturnType<typeof findCouponByCode>> = null;
  if (input.couponCode) {
    couponRow = await findCouponByCode(input.couponCode);
    if (!couponRow) throw badRequest("That coupon code does not exist.");
  }

  const created = await prisma.$transaction(
    async (tx) => {
      const activeCart = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "Cart" WHERE id = ${cart.id} FOR UPDATE`;
      if (activeCart[0]?.status !== "ACTIVE") throw new ApiError(409, "CART_CONVERTED", "Your bag has already been checked out.");
      // Lock inventory rows to prevent overselling under concurrency.
      const variantIds = cart.items.map((i) => i.variantId);
      const locked = await tx.$queryRaw<
        { variantId: string; availableQty: number; reservedQty: number }[]
      >`
      SELECT "variantId", "availableQty", "reservedQty" FROM "Inventory"
      WHERE "variantId" IN (${Prisma.join(variantIds)})
      FOR UPDATE
    `;
      const invMap = new Map(locked.map((r) => [r.variantId, r]));

      for (const item of cart.items) {
        const inv = invMap.get(item.variantId);
        if (!inv || inv.availableQty < item.quantity) {
          throw new ApiError(
            409,
            "OUT_OF_STOCK",
            "Stock changed while checking out",
            {
              sku: item.variant.sku,
            },
          );
        }
      }

      const lines = cart.items.map((item) => {
        const unitPricePaise =
          item.variant.pricePaise ?? item.variant.product.pricePaise;

        return {
          variantId: item.variantId,
          productId: item.variant.productId,
          productName: item.variant.product.name,
          productSlug: item.variant.product.slug,
          sku: item.variant.sku,
          colorName: item.variant.colorName,
          size: item.variant.size,
          quantity: item.quantity,
          unitPricePaise,
          lineTotalPaise: unitPricePaise * item.quantity,
          unitWeightGrams: item.variant.product.weightGrams,
          hsnCode: item.variant.product.hsnCode,
          gstRateBps: item.variant.product.gstRateBps,
          unitLengthCm: item.variant.product.lengthCm,
          unitWidthCm: item.variant.product.widthCm,
          unitHeightCm: item.variant.product.heightCm,
        };
      });
      const subtotalPaise = lines.reduce((a, l) => a + l.lineTotalPaise, 0);
      // Persist the coupon discount against individual order items so later
      // returns can calculate the correct refundable merchandise value.
      let itemDiscountPaise = lines.map(() => 0);

      // ---- Payment method eligibility (Settings -> Payments & Checkout) ----
      const isCod = input.paymentMode === PaymentMode.COD;
      if (!isCod && !checkoutSettings.prepaidEnabled) {
        throw badRequest(
          "Prepaid checkout is currently unavailable. Please choose Cash on Delivery.",
        );
      }
      if (isCod && !checkoutSettings.codEnabled) {
        throw badRequest(
          "Cash on Delivery is currently unavailable. Please pay online.",
        );
      }
      if (
        isCod &&
        codBounds.minRupees > 0 &&
        subtotalPaise < rupeesToPaise(codBounds.minRupees)
      ) {
        throw badRequest(
          "Cash on delivery is available for orders of ₹" +
            codBounds.minRupees +
            " and above.",
        );
      }
      if (
        isCod &&
        codBounds.effectiveMaxRupees > 0 &&
        subtotalPaise > rupeesToPaise(codBounds.effectiveMaxRupees)
      ) {
        throw badRequest(
          "Cash on delivery is not available for orders above ₹" +
            codBounds.effectiveMaxRupees,
        );
      }

      // ---- Coupon (server-authoritative; the client supplies ONLY the code) ----
      // A coupon row lock (FOR UPDATE) serializes concurrent redemptions; the
      // validity, usage limits and the discount are all RE-EVALUATED inside the
      // lock, so races cannot exhaust limits. The minimum order value is
      // evaluated against the PRE-DISCOUNT eligible subtotal (documented rule).
      let couponDiscountPaise = 0;
      let couponFreeShipping = false;
      let appliedCoupon: { id: string; code: string } | null = null;
      if (couponRow) {
        await tx.$queryRaw`SELECT id FROM "Coupon" WHERE id = ${couponRow.id} FOR UPDATE`;
        // Fresh read under the lock: timesUsed may have changed concurrently.
        const fresh = await tx.coupon.findUniqueOrThrow({
          where: { id: couponRow.id },
          include: { products: { select: { productId: true } } },
        });
        const cartLines = {
          items: lines.map((line) => ({
            variantId: line.variantId,
            productId: line.productId,
            quantity: line.quantity,
            unitPricePaise: line.unitPricePaise,
          })),
        };
        const evaluation = evaluateLoadedCoupon(
          fresh,
          cartLines,
          { userId: req.user?.sub ?? null, email: "" },
          shippingRule,
        );
        if (!evaluation.ok)
          throw new ApiError(400, evaluation.code, evaluation.message);
        const customerCheck = await checkCustomerEligibility(tx, fresh, {
          userId: req.user?.sub ?? null,
          email,
        });
        if (customerCheck && !customerCheck.ok)
          throw new ApiError(400, customerCheck.code, customerCheck.message);
        couponDiscountPaise = evaluation.discountPaise;
        couponFreeShipping = evaluation.freeShipping;

        // Empty coupon product restrictions mean every cart product is eligible.
        // Otherwise, only the explicitly restricted product IDs receive a share.
        const eligibleProductIds =
          fresh.products.length > 0
            ? fresh.products.map((product) => product.productId)
            : null;

        itemDiscountPaise = allocateCouponDiscount(
          lines.map((line) => ({
            productId: line.productId,
            lineTotalPaise: line.lineTotalPaise,
          })),
          couponDiscountPaise,
          eligibleProductIds,
        );

        appliedCoupon = { id: fresh.id, code: fresh.code };
      }

      // Shipping is evaluated on the PRE-DISCOUNT subtotal; a FREE_SHIPPING
      // coupon zeroes the charge itself. Totals are then discount-adjusted.
      const baseTotals = computeTotals(
        lines.map((l) => ({
          unitPricePaise: l.unitPricePaise,
          quantity: l.quantity,
        })),
        shippingRule,
      );
      const shippingForOrder = couponFreeShipping
        ? 0
        : baseTotals.shippingPaise;
      const codChargePaise = isCod ? 10000 : 0;
      const codDepositPaise = isCod ? 20000 : 0;

      const orderTotalPaise = Math.max(
        0,
        baseTotals.subtotalPaise -
          couponDiscountPaise +
          shippingForOrder +
          baseTotals.taxPaise +
          codChargePaise,
      );

      if (!isCod && orderTotalPaise < 100) {
        throw badRequest("Online checkout requires at least ₹1 payable. Please adjust your coupon or bag.");
      }
      if (isCod && orderTotalPaise < codDepositPaise) {
        throw badRequest(
          "COD orders must have a minimum payable total of ₹200.",
        );
      }

      const totals = {
        subtotalPaise: baseTotals.subtotalPaise,
        discountPaise: couponDiscountPaise,
        shippingPaise: shippingForOrder,
        taxPaise: baseTotals.taxPaise,
        totalPaise: orderTotalPaise,
      };

      // A COD checkout is a valid business order immediately: CONFIRMED with a
      // COD_PENDING payment state, fulfilled without an online payment, and
      // only marked PAID when the cash is collected (admin collect-cod action).
      // A prepaid checkout stays PENDING_PAYMENT: it is a payment attempt, not
      // a confirmed order, until the verified provider webhook confirms it.
      const created = await tx.order.create({
        data: {
          orderNumber: generateOrderNumber(),
          userId: req.user?.sub ?? null,
          email,
          status: OrderStatus.PENDING_PAYMENT,
          paymentStatus: PaymentStatus.PENDING,
          paymentMode: input.paymentMode,
          codChargePaise,
          codDepositPaise,
          codBalancePaise: isCod ? orderTotalPaise - codDepositPaise : 0,
          subtotalPaise: totals.subtotalPaise,
          discountPaise: totals.discountPaise,
          couponId: appliedCoupon?.id ?? null,
          couponCode: appliedCoupon?.code ?? null,
          shippingPaise: totals.shippingPaise,
          taxPaise: totals.taxPaise,
          totalPaise: totals.totalPaise,
          shippingAddress: input.address as unknown as Prisma.InputJsonValue,
          items: {
            create: lines.map(({ variantId, productId, ...rest }, index) => ({
              ...rest,
              discountPaise: itemDiscountPaise[index],
              variant: { connect: { id: variantId } },
            })),
          },
          statusEvents: {
            create: {
              fromStatus: "NONE",
              toStatus: "PENDING_PAYMENT",
              note: isCod
                ? "COD order created - refundable ₹200 deposit pending"
                : "Prepaid order created - full payment pending",
            },
          },
        },
        include: orderInclude,
      });

      // Reserve inventory + movement history.
      for (const item of cart.items) {
        await tx.inventory.update({
          where: { variantId: item.variantId },
          data: {
            availableQty: { decrement: item.quantity },
            reservedQty: { increment: item.quantity },
          },
        });
        await tx.inventoryMovement.create({
          data: {
            variantId: item.variantId,
            deltaQty: -item.quantity,
            type: "RESERVE",
            reference: created.orderNumber,
          },
        });
        // Keep cart line prices in sync with what was actually charged.
        await tx.cartItem.update({
          where: { id: item.id },
          data: {
            unitPricePaise:
              item.variant.pricePaise ?? item.variant.product.pricePaise,
          },
        });
      }

      await tx.payment.create({
        data: {
          orderId: created.id,
          provider: paymentService.providerName(),
          method: input.method,
          purpose: isCod
            ? PaymentPurpose.COD_DEPOSIT
            : PaymentPurpose.ORDER_PAYMENT,
          amountPaise: isCod ? codDepositPaise : totals.totalPaise,
        },
      });

      // Mark cart converted; checkout complete.
      await tx.cart.update({
        where: { id: cart.id },
        data: { status: "CONVERTED" },
      });

      // Consume the coupon usage reservation inside the same transaction
      // (mirrors the inventory reservation; released on failure/expiry/cancel).
      if (appliedCoupon) {
        await redeemCouponInTx(tx, {
          couponId: appliedCoupon.id,
          orderId: created.id,
          userId: req.user?.sub ?? null,
          email,
          discountPaise: couponDiscountPaise,
        });
      }

      return created;
    },
    { timeout: 15000 },
  );

  // The snapshot captured inside the transaction predates the payment row
  // created later in the same transaction (its `payments` include is empty).
  // Re-fetch the complete order so the provider session can be created from it.
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: created.id },
    include: orderInclude,
  });

  // Provider session creation happens outside the DB transaction.
  const payment = await paymentService.createPaymentSession(order);

  // Prepaid: the order stays PENDING_PAYMENT and no order-created notification
  // is sent until the payment is verified via the provider webhook.
  return { order, payment };
};

export const serializeOrder = (
  order: Prisma.OrderGetPayload<{ include: typeof orderInclude }>,
  withEvents = false,
) => {
  const base = {
    id: order.id,
    orderNumber: order.orderNumber,
    email: order.email,
    status: order.status,
    paymentStatus: order.paymentStatus,
    subtotal: paiseToRupees(order.subtotalPaise),
    discount: paiseToRupees(order.discountPaise),
    couponCode: order.couponCode ?? null,
    shipping: paiseToRupees(order.shippingPaise),
    tax: paiseToRupees(order.taxPaise),
    total: paiseToRupees(order.totalPaise),
    shippingAddress: order.shippingAddress,
    placedAt: order.placedAt,
    createdAt: order.createdAt,
    items: order.items.map((i) => ({
      id: i.id,
      name: i.productName,
      slug: i.productSlug,
      sku: i.sku,
      color: i.colorName,
      size: i.size,
      quantity: i.quantity,
      price: paiseToRupees(i.unitPricePaise),
      lineTotal: paiseToRupees(i.lineTotalPaise),
    })),
    payments: order.payments.map((p) => ({
      method: p.method,
      status: p.status,
      provider: p.provider,
    })),
    shipment: order.shipments[0]
      ? {
          carrier: order.shipments[0].carrier,
          trackingNumber: order.shipments[0].trackingNumber,
          status: order.shipments[0].status,
          shippedAt: order.shipments[0].shippedAt,
          deliveredAt: order.shipments[0].deliveredAt,
        }
      : null,
  };
  if (!withEvents) return base;
  return {
    ...base,
    events: order.statusEvents.map((e) => ({
      status: e.toStatus,
      note: e.note,
      at: e.createdAt,
    })),
  };
};

export const getOrderForCustomer = async (
  userId: string | null,
  orderNumber: string,
  withEvents = false,
) => {
  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: orderInclude,
  });
  if (!order) throw notFound("Order not found");
  if (order.userId && userId && order.userId !== userId) {
    throw forbidden(); // IDOR guard
  }
  if (!order.userId || userId !== order.userId) {
    throw notFound("Order not found"); // do not reveal existence
  }
  return serializeOrder(order, withEvents);
};

export const listCustomerOrders = async (userId: string) => {
  const orders = await prisma.order.findMany({
    where: { userId },
    include: orderInclude,
    orderBy: { createdAt: "desc" },
  });
  return orders.map((o) => serializeOrder(o));
};

// Internal: confirm an order after a verified webhook (see payment module).
//
// The order row is locked FOR UPDATE first, so this can never race with the
// expiry sweep or an admin cancellation: an attempt that already expired
// (CANCELLED) can never be resurrected by a delayed webhook. If money
// genuinely arrived after the order was closed, the capture is recorded and
// flagged for manual reconciliation/refund instead of confirming a dead order.
export const confirmOrderPayment = async (providerPaymentId: string) => {
  const payment = await prisma.payment.findFirst({
    where: { providerPaymentId },
    include: { order: { include: { items: true } } },
  });
  if (!payment) throw notFound("Payment not found for " + providerPaymentId);
  if (payment.status === "CAPTURED" && payment.webhookVerifiedAt) {
    return payment.order; // idempotent replay
  }

  let late = false;
  let alreadyProcessed = false;
  const confirmed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${payment.orderId} FOR UPDATE`;

    // Re-read the payment only after acquiring the same order lock used by
    // failure/expiry handling. This serializes capture and failure webhooks.
    const currentPayment = await tx.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });

    const current = await tx.order.findUniqueOrThrow({
      where: { id: payment.orderId },
      include: { items: true, payments: true },
    });

    // A concurrent/replayed capture already committed. Do not create another
    // status event, inventory movement, shipment, or notification.
    if (
      currentPayment.status === "CAPTURED" &&
      currentPayment.webhookVerifiedAt
    ) {
      alreadyProcessed = true;
      return current;
    }

    // A capture webhook must never downgrade a payment that has already been
    // refunded/collected by a later, valid payment lifecycle operation.
    if (
      currentPayment.status === "REFUNDED" ||
      currentPayment.status === "PARTIALLY_REFUNDED" ||
      currentPayment.status === "COD_COLLECTED"
    ) {
      alreadyProcessed = true;
      return current;
    }

    // Late payment: record capture, but never reopen a closed order.
    if (current.status !== OrderStatus.PENDING_PAYMENT) {
      late = true;

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: "CAPTURED",
          webhookVerifiedAt: new Date(),
          providerPaymentId,
        },
      });

      await tx.orderStatusEvent.create({
        data: {
          orderId: current.id,
          fromStatus: current.status,
          toStatus: current.status,
          note: "Verified payment arrived after the order was closed - manual reconciliation/refund required",
        },
      });

      await recordBusinessEventInTx(
        tx,
        "PAYMENT_LATE",
        "PAYMENT_LATE:" + payment.id,
        orderNotificationPayload(current, {
          reason:
            "Verified payment captured after the order expired/was cancelled - refund or reconcile manually",
        }),
      );

      return current;
    }

    if (
      !canTransitionOrderStatus(
        current.status,
        OrderStatus.CONFIRMED,
      )
    ) {
      throw badRequest(
        `Invalid order status transition: ${current.status} -> CONFIRMED`,
      );
    }

    // Record verified payment.
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: "CAPTURED",
        webhookVerifiedAt: new Date(),
        providerPaymentId,
      },
    });

    const isCodDeposit =
      payment.purpose === PaymentPurpose.COD_DEPOSIT &&
      current.paymentMode === PaymentMode.COD;

    const order = await tx.order.update({
      where: { id: payment.orderId },
      data: {
        paymentStatus: isCodDeposit
          ? PaymentStatus.COD_PENDING
          : PaymentStatus.PAID,
        status: OrderStatus.CONFIRMED,
        placedAt: new Date(),
      },
      include: orderInclude,
    });

    await tx.orderStatusEvent.create({
      data: {
        orderId: order.id,
        fromStatus: "PENDING_PAYMENT",
        toStatus: "CONFIRMED",
        note: isCodDeposit
          ? "COD security deposit of ₹200 verified successfully"
          : "Payment verified via webhook",
      },
    });

    // Prepaid: convert reservations into sales.
    // COD: retain reservations until the delivery balance is collected.
    if (!isCodDeposit) {
      for (const item of order.items) {
        if (!item.variantId) continue;

        await tx.inventory.update({
          where: { variantId: item.variantId },
          data: {
            reservedQty: { decrement: item.quantity },
            soldQty: { increment: item.quantity },
          },
        });

        await tx.inventoryMovement.create({
          data: {
            variantId: item.variantId,
            deltaQty: item.quantity,
            type: "SALE",
            reference: order.orderNumber,
          },
        });
      }
    }

    await tx.shipment.create({
      data: { orderId: order.id },
    });
    await recordBusinessEventInTx(
      tx,
      "ORDER_CREATED",
      "ORDER_CREATED:" + order.id,
      orderNotificationPayload(order),
    );

    await recordBusinessEventInTx(
      tx,
      "PAYMENT_SUCCEEDED",
      "PAYMENT_SUCCEEDED:" + payment.id,
      orderNotificationPayload(order, {
        reason: "Verified webhook confirmed the payment",
      }),
    );

    return order;
  });

  if (alreadyProcessed) return confirmed;

  if (late) {
    void flushOutbox().catch(() => undefined);
    return confirmed;
  }

  // Transaction committed: customer and business notifications happen outside it.
  notifyOrderConfirmed(confirmed.orderNumber);
  void flushOutbox().catch(() => undefined);
  return confirmed;
};

// Release reservations if a payment is definitively failed/expired.
// Returns true when the order actually transitioned (callers rely on this to
// send the failure notification exactly once).
export const failOrderPayment = async (
  orderId: string,
  reason = "Payment failed or abandoned",
  paymentId?: string,
) => {
  const notificationOrder = await prisma.$transaction(async (tx) => {
    // Capture, failure and expiry all lock the order first. Keeping the lock
    // order consistent prevents a capture/failure race from downgrading state.
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

    const fresh = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!fresh) return null;

    if (paymentId) {
      const payment = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!payment || payment.orderId !== orderId) {
        throw notFound("Payment not found for order");
      }

      // Never overwrite a successful or refunded payment with a delayed
      // failure notification. The order and payment are checked under lock.
      if (
        payment.status === "CAPTURED" ||
        payment.status === "REFUNDED" ||
        payment.status === "PARTIALLY_REFUNDED" ||
        payment.status === "COD_COLLECTED"
      ) {
        return null;
      }

      // Update only non-terminal attempts. EXPIRED remains EXPIRED; FAILED is
      // safe to replay and can still finish cancellation after an old partial
      // write from a pre-fix deployment.
      if (payment.status === "CREATED" || payment.status === "AUTHORIZED") {
        await tx.payment.updateMany({
          where: {
            id: payment.id,
            status: { in: ["CREATED", "AUTHORIZED"] },
          },
          data: { status: "FAILED" },
        });
      }
    }

    if (fresh.status !== OrderStatus.PENDING_PAYMENT) return null;
    if (
      !canTransitionOrderStatus(
        fresh.status,
        OrderStatus.CANCELLED,
      )
    ) {
      throw badRequest(
        `Invalid order status transition: ${fresh.status} -> CANCELLED`,
      );
    }
    await tx.order.update({
      where: { id: orderId },
      data: {
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.FAILED,
      },
    });
    await tx.orderStatusEvent.create({
      data: {
        orderId,
        fromStatus: "PENDING_PAYMENT",
        toStatus: "CANCELLED",
        note: reason,
      },
    });

    // The failed attempt releases its coupon usage reservation as well.
    await releaseCouponRedemptionInTx(tx, orderId, "Payment failed: " + reason);
    // Release inventory reservations.
    for (const item of fresh.items) {
      if (!item.variantId) continue;

      await tx.inventory.update({
        where: { variantId: item.variantId },
        data: {
          availableQty: { increment: item.quantity },
          reservedQty: { decrement: item.quantity },
        },
      });

      await tx.inventoryMovement.create({
        data: {
          variantId: item.variantId,
          deltaQty: item.quantity,
          type: "RELEASE",
          reference: fresh.orderNumber,
        },
      });
    }

    // Record the failure notification exactly once per order.
    await recordBusinessEventInTx(
      tx,
      "PAYMENT_FAILED",
      "PAYMENT_FAILED:" + orderId,
      orderNotificationPayload(
        {
          ...fresh,
          paymentStatus: PaymentStatus.FAILED,
        },
        { reason },
      ),
    );

    return fresh;
  });

  if (!notificationOrder) return false;

  void flushOutbox().catch(() => undefined);
  return true;
};

// ---- Prepaid attempt expiry (abandonment) ----
// An unpaid prepaid attempt is never assumed abandoned just because payment
// has not arrived; it expires only after the configured TTL
// (PENDING_PAYMENT_TTL_MINUTES). Expiry releases the inventory reservation
// safely and can never race with a verified webhook: both paths lock the
// order row and re-check the PENDING_PAYMENT status inside the transaction.

const expireOrderInTx = async (
  order: Prisma.OrderGetPayload<{ include: { items: true; payments: true } }>,
): Promise<boolean> => {
  const transitioned = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUnique({
      where: { id: order.id },
      include: { items: true },
    });
    if (!fresh || fresh.status !== OrderStatus.PENDING_PAYMENT) return false;
    if (
      !canTransitionOrderStatus(
        fresh.status,
        OrderStatus.CANCELLED,
      )
    ) {
      return false;
    }
    await tx.payment.updateMany({
      where: { orderId: order.id, status: "CREATED" },
      data: { status: "EXPIRED" },
    });
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.FAILED,
      },
    });
    await tx.orderStatusEvent.create({
      data: {
        orderId: order.id,
        fromStatus: "PENDING_PAYMENT",
        toStatus: "CANCELLED",
        note:
          "Payment attempt expired (TTL " +
          env.PENDING_PAYMENT_TTL_MINUTES +
          " minutes)",
      },
    });
    // The expired attempt releases its coupon usage reservation as well.
    await releaseCouponRedemptionInTx(tx, order.id, "Payment attempt expired");
    for (const item of fresh.items) {
      if (!item.variantId) continue;

      await tx.inventory.update({
        where: { variantId: item.variantId },
        data: {
          availableQty: { increment: item.quantity },
          reservedQty: { decrement: item.quantity },
        },
      });

      await tx.inventoryMovement.create({
        data: {
          variantId: item.variantId,
          deltaQty: item.quantity,
          type: "RELEASE",
          reference: fresh.orderNumber,
        },
      });
    }

    await recordBusinessEventInTx(
      tx,
      "PAYMENT_EXPIRED",
      "PAYMENT_EXPIRED:" + order.id,
      orderNotificationPayload(
        {
          ...fresh,
          paymentStatus: PaymentStatus.FAILED,
        },
        { reason: "Payment attempt expired after the configured timeout" },
      ),
    );

    return true;
  });

  if (transitioned) {
    void flushOutbox().catch(() => undefined);
  }

  return transitioned;
};

// Expire one stale attempt (used by the lightweight public status poll).
export const expirePendingOrderIfStale = async (orderNumber: string) => {
  if (env.PENDING_PAYMENT_TTL_MINUTES <= 0) return false;
  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: { items: true, payments: true },
  });
  if (!order || order.status !== OrderStatus.PENDING_PAYMENT) return false;
  const cutoff = new Date(
    Date.now() - env.PENDING_PAYMENT_TTL_MINUTES * 60_000,
  );
  if (order.createdAt >= cutoff) return false;
  return expireOrderInTx(order);
};

// Ops sweep (admin endpoint / scheduled cron): expire every stale attempt.
export const expireStalePendingPayments = async () => {
  if (env.PENDING_PAYMENT_TTL_MINUTES <= 0) return 0;
  const cutoff = new Date(
    Date.now() - env.PENDING_PAYMENT_TTL_MINUTES * 60_000,
  );
  const stale = await prisma.order.findMany({
    where: { status: OrderStatus.PENDING_PAYMENT, createdAt: { lt: cutoff } },
    include: { items: true, payments: true },
    take: 100,
  });
  let expired = 0;
  for (const order of stale) {
    if (await expireOrderInTx(order)) expired += 1;
  }
  return expired;
};
