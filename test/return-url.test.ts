import { describe, expect, it } from "vitest";
import config from "../src/config/env.config";
import { receiveReturnUrl, withPaymentRef } from "../src/utils/return-url.utils";

describe("where a payer lands back after paying on a provider's page", () => {
    const base = String(config.FRONTEND_URL).replace(/\/+$/, "");

    it("names the payment on a payment link page, so another browser or app still finds it", () => {
        expect(withPaymentRef(`${base}/pay/shop-123`, "SP_TX_ABC123")).toBe(`${base}/pay/shop-123?ref=SP_TX_ABC123`);
        // And still passes the check that keeps payers on our own site
        expect(receiveReturnUrl({ redirectUrl: withPaymentRef(`${base}/pay/shop-123`, "SP_TX_ABC123") })).toBe(`${base}/pay/shop-123?ref=SP_TX_ABC123`);
    });

    it("leaves every other address alone", () => {
        expect(withPaymentRef(`${base}/dashboard/user/wallet?topup=done`, "SP_TX_1")).toBe(`${base}/dashboard/user/wallet?topup=done`);
        expect(withPaymentRef("https://elsewhere.example/pay/x", "SP_TX_1")).toBe("https://elsewhere.example/pay/x");
        expect(withPaymentRef(undefined, "SP_TX_1")).toBeUndefined();
    });
});
