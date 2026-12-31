import { describe, expect, it } from "vitest";
import { parseCourierQuotes } from "../../src/modules/shipping/shiprocket.actions";

describe("Shiprocket courier quote parsing", () => {
  it("accepts actual quotes and filters blocked or invalid providers", () => {
    expect(parseCourierQuotes({ data: { available_courier_companies: [
      { courier_company_id: 12, courier_name: "Courier", rate: "58.25", etd: "2 days" },
      { courier_company_id: 13, courier_name: "Blocked", rate: 1, blocked: 1 },
      { courier_company_id: null, courier_name: "Invalid" },
    ] } })).toEqual([{ id: 12, name: "Courier", rate: 58.25, etd: "2 days" }]);
  });
  it("distinguishes no couriers from an invalid response", () => {
    expect(parseCourierQuotes({ data: { available_courier_companies: [] } })).toEqual([]);
    expect(() => parseCourierQuotes({ message: "Failure" })).toThrow();
  });
});
