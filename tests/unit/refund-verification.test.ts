import { describe, it, expect, vi, afterEach } from "vitest";
import { RazorpayGateway } from "../../src/modules/payment/razorpay.gateway";
import { verifyProviderRefund } from "../../src/modules/returns/returns.refund.service";

afterEach(() => vi.unstubAllGlobals());
describe("refund provider verification", () => {
  const refund = { payment: { provider: "razorpay", providerPaymentId: "pay_X" }, amountPaise: 19990 };
  const result = { status: "processed", providerRefundId: "rfnd_X", providerPaymentId: "pay_X", amountPaise: 19990, currency: "INR" };
  it("requires the original payment and exact refund amount", () => {
    expect(() => verifyProviderRefund(refund, result, "rfnd_X")).not.toThrow();
    expect(() => verifyProviderRefund(refund, { ...result, providerPaymentId: "pay_OTHER" }, "rfnd_X")).toThrow();
    expect(() => verifyProviderRefund(refund, { ...result, amountPaise: 19900 }, "rfnd_X")).toThrow();
    expect(() => verifyProviderRefund(refund, { ...result, currency: "USD" }, "rfnd_X")).toThrow();
  });
  it("extracts verified provider refund metadata from the lookup", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "rfnd_X", status: "processed", payment_id: "pay_X", amount: 19990, currency: "INR" }), { status: 200 })));
    expect(await new RazorpayGateway("test_key", "test_secret").fetchRefund("rfnd_X")).toEqual(result);
  });
});
