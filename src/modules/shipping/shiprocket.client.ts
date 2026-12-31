import { env } from "../../config/env";

const SHIPROCKET_BASE_URL = "https://apiv2.shiprocket.in/v1/external";

interface ShiprocketAuthResponse {
  token?: string;
  message?: string;
}

interface ShiprocketErrorResponse {
  message?: string;
  errors?: unknown;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;
let authInFlight: Promise<string> | null = null;

// Authenticate using the dedicated Shiprocket API user.
const performShiprocketAuthentication = async (): Promise<string> => {
  if (!env.SHIPROCKET_EMAIL || !env.SHIPROCKET_PASSWORD) {
    throw new Error("Shiprocket API credentials are not configured.");
  }

  const response = await fetch(`${SHIPROCKET_BASE_URL}/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      email: env.SHIPROCKET_EMAIL,
      password: env.SHIPROCKET_PASSWORD,
    }),
    signal: AbortSignal.timeout(15000),
  });

  let data: ShiprocketAuthResponse;

  try {
    data = (await response.json()) as ShiprocketAuthResponse;
  } catch {
    throw new Error(
      `Shiprocket authentication returned an invalid response. HTTP ${response.status}`,
    );
  }

  if (!response.ok || !data.token) {
    throw new Error(
      `Shiprocket authentication failed: ${
        data.message ?? `HTTP ${response.status}`
      }`,
    );
  }

  // Shiprocket tokens have a 10-day validity.
  // Refresh after 9 days to avoid using an expired token.
  cachedToken = {
    value: data.token,
    expiresAt: Date.now() + 9 * 24 * 60 * 60 * 1000,
  };

  return data.token;
};

export const authenticateShiprocket = async (): Promise<string> => {
  if (authInFlight) return authInFlight;
  authInFlight = performShiprocketAuthentication().finally(() => {
    authInFlight = null;
  });
  return authInFlight;
};

// Return the cached token or authenticate again.
export const getShiprocketToken = async (): Promise<string> => {
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.value;
  }

  return authenticateShiprocket();
};

// Centralized authenticated API request handler.
export const shiprocketRequest = async <T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> => {
  if (env.SHIPROCKET_ENABLED !== "true") {
    throw new Error("Shiprocket integration is currently disabled.");
  }

  const method = (options.method ?? "GET").toUpperCase();

  const makeRequest = async (token: string) =>
    fetch(`${SHIPROCKET_BASE_URL}${endpoint}`, {
      ...options,
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...options.headers,
        Authorization: `Bearer ${token}`,
      },
      signal: options.signal ?? AbortSignal.timeout(20000),
    });

  let token = await getShiprocketToken();
  let response = await makeRequest(token);

  // Retry only safe, read-only requests after an authentication failure.
  if (response.status === 401 && ["GET", "HEAD"].includes(method)) {
    // Clear the cached token only if it is still the token used
    // by this request. Another request may already have refreshed it.
    if (cachedToken?.value === token) {
      cachedToken = null;
    }

    token = await getShiprocketToken();
    response = await makeRequest(token);
  }

  const responseText = await response.text();

  let data: unknown = null;

  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    throw new Error(
      `Shiprocket returned an invalid response. HTTP ${response.status}`,
    );
  }

  if (!response.ok) {
    const message =
      data &&
      typeof data === "object" &&
      "message" in data &&
      typeof data.message === "string"
        ? data.message
        : `Shiprocket request failed. HTTP ${response.status}`;

    throw new Error(message);
  }

  return data as T;
};

// Check courier availability and shipping rates.
// This is a read-only Shiprocket API operation.
export const checkShiprocketServiceability = async (params: {
  deliveryPincode: string;
  cod: boolean;
  weightKg: number;
  lengthCm: number;
  breadthCm: number;
  heightCm: number;
}) => {
  const query = new URLSearchParams({
    pickup_postcode: env.SHIPROCKET_PICKUP_PINCODE,
    delivery_postcode: params.deliveryPincode,
    cod: params.cod ? "1" : "0",
    weight: String(params.weightKg),
    length: String(params.lengthCm),
    breadth: String(params.breadthCm),
    height: String(params.heightCm),
  });

  return shiprocketRequest<unknown>(
    `/courier/serviceability/?${query.toString()}`,
    {
      method: "GET",
    },
  );
};

// Shiprocket custom-order payload. Amounts are in rupees as required by Shiprocket.
export interface ShiprocketCreateOrderPayload {
  order_id: string;
  order_date: string;
  pickup_location: string;
  billing_customer_name: string;
  billing_last_name: string;
  billing_address: string;
  billing_address_2?: string;
  billing_city: string;
  billing_pincode: number;
  billing_state: string;
  billing_country: "India";
  billing_email: string;
  billing_phone: number;
  shipping_customer_name: string;
  shipping_last_name: string;
  shipping_address: string;
  shipping_address_2?: string;
  shipping_city: string;
  shipping_pincode: number;
  shipping_state: string;
  shipping_country: "India";
  shipping_email: string;
  shipping_phone: number;
  shipping_is_billing: true;
  order_items: Array<{
    name: string;
    sku: string;
    units: number;
    selling_price: number;
    discount?: number;
  }>;
  payment_method: "Prepaid" | "COD";
  sub_total: number;
  total_discount?: number;
  partial_cod_collected?: number;
  seller_cod_charge?: number;
  shipping_charges: number;
  length: number;
  breadth: number;
  height: number;
  weight: number;
}

export interface ShiprocketCreateOrderResponse {
  order_id?: number | string;
  shipment_id?: number | string;
  status?: number | string;
  message?: string;
  [key: string]: unknown;
}

/**
 * Creates a Shiprocket custom order.
 *
 * IMPORTANT: This is a non-idempotent write. A timeout can occur after
 * Shiprocket has accepted the request. Callers must persist an IN_PROGRESS
 * attempt before invoking this method and mark uncertain outcomes UNKNOWN.
 * Never blindly retry this operation after a timeout; reconcile with
 * Shiprocket's order/shipment read APIs first.
 */
export const createShiprocketOrder = async (
  payload: ShiprocketCreateOrderPayload,
): Promise<ShiprocketCreateOrderResponse> => {
  const result = await shiprocketRequest<ShiprocketCreateOrderResponse>(
    "/orders/create/adhoc",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

  if (
    !result ||
    !Number.isSafeInteger(Number(result.order_id)) || Number(result.order_id) <= 0 ||
    !Number.isSafeInteger(Number(result.shipment_id)) || Number(result.shipment_id) <= 0 ||
    (result.status != null && String(result.status) === "0")
  ) {
    throw new Error(
      result?.message ?? "Shiprocket did not confirm order creation.",
    );
  }

  return result;
};



/** Read-only reconciliation helpers. These never create or modify shipments. */
export const getShiprocketOrder = async (orderId: number | string) =>
  shiprocketRequest<unknown>(`/orders/show/${encodeURIComponent(String(orderId))}`, {
    method: "GET",
  });

export const getShiprocketShipment = async (shipmentId: number | string) =>
  shiprocketRequest<unknown>(`/shipments/${encodeURIComponent(String(shipmentId))}`, {
    method: "GET",
  });
