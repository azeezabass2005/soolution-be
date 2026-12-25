import { describe, expect, it } from "vitest";
import { shortAddress, YC_ADDRESS_MAX } from "../src/services/yellowcard.service";

describe("the address sent to Yellow Card", () => {
    it("leaves a short address as it is", () => {
        expect(shortAddress("1 Example Road, Ikeja, Lagos, NG")).toBe("1 Example Road, Ikeja, Lagos, NG");
        expect(shortAddress("")).toBe("");
        expect(shortAddress(undefined)).toBe("");
    });

    it("drops repeats, the LGA and the country before anything else, keeping street, city and state", () => {
        const long = "12 Sample Crescent, Example Estate Phase Two, Off Long Example Expressway Road, Lagos, Testville LGA, Lagos, NG";
        const out = shortAddress(long);
        expect(out.length).toBeLessThanOrEqual(YC_ADDRESS_MAX);
        expect(out.startsWith("12 Sample Crescent")).toBe(true);
        expect(out).toContain("Lagos");
        expect(out).not.toContain("LGA");
    });

    it("trims middle parts, and cuts a street that is too long on its own at a word", () => {
        const many = ["5 A Street", "Part one of a long estate name", "Part two area", "Part three district", "Part four locality", "Kano"].join(", ");
        const out = shortAddress(many);
        expect(out.length).toBeLessThanOrEqual(YC_ADDRESS_MAX);
        expect(out.startsWith("5 A Street")).toBe(true);
        expect(out.endsWith("Kano")).toBe(true);
        const street = "Plot ".concat("123 Very Long Street Name ".repeat(8));
        const cut = shortAddress(street);
        expect(cut.length).toBeLessThanOrEqual(YC_ADDRESS_MAX);
        expect(cut.endsWith(" ")).toBe(false);
    });
});
