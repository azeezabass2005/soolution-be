import { describe, expect, it } from "vitest";
import { parsePostRegistration } from "../src/validators/z-register";

const step2 = { countryOfResidence: "NG", purpose: "business", hearAboutUs: "friends" };

describe("second sign-up step: the WhatsApp number", () => {
    it("accepts a blank number (it was given on the first page) and leaves it out", () => {
        const parsed = parsePostRegistration({ ...step2, phoneNumber: "" });
        expect(parsed.phoneNumber).toBeUndefined();
        expect(parsePostRegistration({ ...step2, phoneNumber: "   " }).phoneNumber).toBeUndefined();
        expect(parsePostRegistration(step2).phoneNumber).toBeUndefined();
    });

    it("accepts international numbers of any country, and refuses junk", () => {
        expect(parsePostRegistration({ ...step2, phoneNumber: "+2348012345678" }).phoneNumber).toBe("+2348012345678");
        expect(parsePostRegistration({ ...step2, phoneNumber: "+22997123456" }).phoneNumber).toBe("+22997123456");
        expect(() => parsePostRegistration({ ...step2, phoneNumber: "abc" })).toThrow(/valid WhatsApp number/);
    });
});
