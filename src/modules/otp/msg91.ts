import { env } from "../../config/env";

// MSG91 OTP API accepts a caller-generated code. Verification is performed by
// our own purpose-bound, rate-limited challenge service, never by phone alone.
export const msg91Configured = () =>
  Boolean(env.MSG91_AUTH_KEY && env.MSG91_OTP_TEMPLATE_ID);

export const normalizeIndianMobile = (value: string): string | null => {
  const input = value.trim().replace(/[\s()-]/g, "");
  const digits = input.replace(/^\+91|^91(?=[6-9]\d{9}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? "+91" + digits : null;
};

export const sendMsg91Otp = async (phone: string, code: string): Promise<boolean> => {
  // Never send a real SMS from an automated test.
  if (env.NODE_ENV === "test" || !msg91Configured()) return false;
  if (normalizeIndianMobile(phone) !== phone || !/^\d{6}$/.test(code)) return false;

  const url = new URL("https://control.msg91.com/api/v5/otp");
  url.searchParams.set("template_id", env.MSG91_OTP_TEMPLATE_ID);
  url.searchParams.set("mobile", phone.slice(1));
  url.searchParams.set("otp", code);
  url.searchParams.set("otp_length", "6");
  url.searchParams.set("otp_expiry", "5");
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authkey: env.MSG91_AUTH_KEY, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    const result = await response.json() as { type?: unknown };
    return response.ok && result.type === "success";
  } catch {
    // Do not log provider responses/errors, URL, code, phone or credentials.
    return false;
  }
};
