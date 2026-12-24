import { describe, expect, it } from "vitest";
import { adjustmentFor, adjustUserRate, cleanAdjustments, RateAdjustmentError, withUserRates } from "../src/common/user-rates";

describe("a customer's own rates", () => {
    it("accepts send / receive / both, a currency, a country or every currency, within ±50%", () => {
        expect(cleanAdjustments([{ direction: "send", market: "kes", percent: 2 }, { direction: "receive", market: "xof-tg", percent: -1.5 }, { direction: "both", market: "*", percent: 1 }]))
            .toEqual([{ direction: "send", market: "KES", percent: 2 }, { direction: "receive", market: "XOF-TG", percent: -1.5 }, { direction: "both", market: "*", percent: 1 }]);
        // The same route twice: the last one counts
        expect(cleanAdjustments([{ direction: "send", market: "KES", percent: 2 }, { direction: "send", market: "KES", percent: 3 }])).toEqual([{ direction: "send", market: "KES", percent: 3 }]);
        for (const bad of [{ direction: "sideways", market: "KES", percent: 1 }, { direction: "send", market: "NGN", percent: 1 }, { direction: "send", market: "KES", percent: 0 }, { direction: "send", market: "KES", percent: 51 }, { direction: "send", market: "Kenya", percent: 1 }]) {
            expect(() => cleanAdjustments([bad])).toThrow(RateAdjustmentError);
        }
    });

    it("uses the most specific change: the country, then the currency, then every currency; one way over both", () => {
        const list = cleanAdjustments([
            { direction: "both", market: "*", percent: 1 },
            { direction: "both", market: "XOF", percent: 2 },
            { direction: "send", market: "XOF", percent: 3 },
            { direction: "receive", market: "XOF-TG", percent: 4 },
        ]);
        expect(adjustmentFor(list, "receive", "XOF", "TG")).toBe(4);
        expect(adjustmentFor(list, "send", "XOF", "TG")).toBe(3);
        expect(adjustmentFor(list, "receive", "XOF", "SN")).toBe(2);
        expect(adjustmentFor(list, "send", "KES")).toBe(1);
        expect(adjustmentFor([], "send", "KES")).toBe(0);
    });

    it("moves the rate only inside that customer's context", () => {
        expect(adjustUserRate(100, "send", "KES")).toBe(100);
        expect(withUserRates([{ direction: "send", market: "KES", percent: 2 }], () => adjustUserRate(100, "send", "KES"))).toBeCloseTo(102, 8);
        expect(withUserRates([{ direction: "send", market: "KES", percent: -2 }], () => adjustUserRate(100, "send", "KES"))).toBeCloseTo(98, 8);
    });
});
