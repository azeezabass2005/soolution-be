import { describe, expect, it, vi } from "vitest";
import { validateCreateOGatewayPayout } from "../src/validators/z-ogateway-transaction";

const run = async (destination: Record<string, unknown>) => {
    const next = vi.fn();
    await validateCreateOGatewayPayout({ body: { amount: 50, fromCurrency: "NGN", toCurrency: "GHS", destination, pin: "1234" } } as any, {} as any, next);
    // next() with nothing: passed; with an error: refused
    return next.mock.calls[0]?.[0];
};

describe("a GHS send's destination", () => {
    it("takes mobile money with its network, and a bank account with its bank", async () => {
        expect(await run({ accountType: "momo", accountName: "Ama Owusu", accountNumber: "0244123456", network: "MTN" })).toBeUndefined();
        expect(await run({ accountType: "bank", accountName: "Ama Owusu", accountNumber: "1234567890123", bank: "GH-ACCESS" })).toBeUndefined();
    });

    it("refuses mobile money without a network and a bank account without a bank", async () => {
        expect(await run({ accountType: "momo", accountName: "Ama Owusu", accountNumber: "0244123456" })).toBeTruthy();
        expect(await run({ accountType: "bank", accountName: "Ama Owusu", accountNumber: "1234567890123" })).toBeTruthy();
        expect(await run({ accountType: "card", accountName: "Ama Owusu", accountNumber: "1234" })).toBeTruthy();
    });
});
