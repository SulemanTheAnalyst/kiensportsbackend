import { env } from "../../config/env";
import { badRequest, ApiError } from "../../lib/errors";
import type { Cart } from "../cart/cart.service";
import { checkShiprocketServiceability } from "./shiprocket.client";
import { parseCourierQuotes } from "./shiprocket.actions";

/** Preliminary carton estimate for checkout, not the final courier rate.
 * Stack product heights and use the maximum footprint; admin must still
 * confirm the real packed measurements before buying shipping.
 */
export async function checkCheckoutServiceability(cart: Cart, pincode: string, cod: boolean) {
  if (env.SHIPROCKET_CHECKOUT_SERVICEABILITY_ENABLED !== "true") return { checked: false, serviceable: null };
  if (env.SHIPROCKET_ENABLED !== "true") throw new ApiError(503, "DELIVERY_CHECK_UNAVAILABLE", "Delivery verification is temporarily unavailable.");
  if (!cart.items.length) throw badRequest("Your bag is empty.");
  let weight = env.SHIPROCKET_CHECKOUT_PACKAGING_GRAMS, length = 0, breadth = 0, height = 0;
  for (const item of cart.items) {
    const p = item.variant.product;
    const dimensions = [Number(p.lengthCm), Number(p.widthCm), Number(p.heightCm)];
    if (!p.weightGrams || dimensions.some(v => !Number.isFinite(v) || v <= 0)) throw badRequest("Delivery cannot be verified for one or more items. Please contact support.");
    weight += p.weightGrams * item.quantity;
    length = Math.max(length, dimensions[0]);
    breadth = Math.max(breadth, dimensions[1]);
    height += dimensions[2] * item.quantity;
  }
  try {
    const result = await checkShiprocketServiceability({ deliveryPincode: pincode, cod, weightKg: weight / 1000, lengthCm: length, breadthCm: breadth, heightCm: height });
    const quotes = parseCourierQuotes(result);
    return { checked: true, serviceable: quotes.length > 0 };
  } catch {
    throw new ApiError(503, "DELIVERY_CHECK_UNAVAILABLE", "Unable to verify delivery right now. Please try again.");
  }
}
