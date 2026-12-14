import { describe, expect, it } from "vitest";
import { getStepSchema } from "../src/validators/z-kyc";
import { USER_TIER } from "../src/common/tier.constants";

const general = (over: Record<string, unknown> = {}) => ({
    applicantName: "Ada Obi",
    applicantEmail: "ada@example.com",
    businessName: "Obi Trading Ltd",
    registrationNumber: "RC 1234567",
    taxNumber: "773673828-0001",
    industries: ["Export & Import Trading"],
    purposes: ["Paying overseas suppliers", "Importing goods"],
    legalEntityType: "llc",
    website: "www.obitrading.com",
    address: { country: "NG", state: "Lagos", lga: "Ikeja", city: "Ikeja", landmark: "Allen bus stop", street: "Flat 2, 5 Allen Avenue", postcode: "100001" },
    description: "We import and distribute industrial equipment across West Africa, serving manufacturers and contractors with spare parts.",
    ...over,
});

const issues = (result: any) => (result.success ? [] : result.error.issues.map((i: any) => `${i.path.join(".")}: ${i.message}`));

describe("business form", () => {
    const schema = getStepSchema("business", "general", true, USER_TIER.BUSINESS)!;

    it("accepts a complete Nigerian business", () => {
        expect(issues(schema.safeParse(general()))).toEqual([]);
    });

    it("limits industries to 3 and purposes to 5", () => {
        const out = issues(schema.safeParse(general({
            industries: ["Oil & Gas", "Insurance", "Fintech & Payments", "Legal Services"],
            purposes: ["Paying overseas suppliers", "Importing goods", "Exporting goods", "Medical payments", "Travel and tourism payments", "Investment and treasury"],
        })));
        expect(out.some((i: string) => i.startsWith("industries"))).toBe(true);
        expect(out.some((i: string) => i.startsWith("purposes"))).toBe(true);
    });

    it("checks Nigerian Tax ID, CAC number, LGA and website", () => {
        const out = issues(schema.safeParse(general({
            taxNumber: "12345",
            registrationNumber: "ABC",
            website: "not a site",
            address: { country: "NG", state: "Lagos", city: "Ikeja", street: "5 Allen Avenue", postcode: "100001" },
        })));
        for (const field of ["taxNumber", "registrationNumber", "website", "address.lga"]) {
            expect(out.some((i: string) => i.startsWith(field))).toBe(true);
        }
    });

    it("institutions pick an institution type instead of industries", () => {
        const institution = getStepSchema("business", "general", true, USER_TIER.INSTITUTION)!;
        const out = issues(institution.safeParse(general()));
        expect(out.some((i: string) => i.startsWith("businessType"))).toBe(true);
        expect(out.some((i: string) => i.startsWith("industries"))).toBe(false);
    });

    it("drafts can hold the multi-select lists", () => {
        const draft = getStepSchema("business", "general", false)!;
        expect(draft.safeParse({ industries: ["Oil & Gas"], purposes: [] }).success).toBe(true);
    });
});

describe("UBOs & Directors", () => {
    const person = (over: Record<string, unknown> = {}) => ({
        id: crypto.randomUUID(), kind: "individual", fullName: "Ada Obi", dateOfBirth: "1985-01-01", country: "NG",
        email: "ada@example.com", phoneNumber: "+2348012345678", ownershipPercentage: 100, isPep: false, idType: "passport", ...over,
    });
    const complete = getStepSchema("business", "ubos", true, USER_TIER.BUSINESS)!;

    it("a business needs a director", () => {
        expect(issues(complete.safeParse([person()])).join()).toMatch(/director/i);
        expect(complete.safeParse([person({ isDirector: true })]).success).toBe(true);
    });

    it("a director may own nothing; an owner may not", () => {
        expect(complete.safeParse([person(), person({ ownershipPercentage: 0, isDirector: true, email: "b@example.com" })]).success).toBe(true);
        expect(complete.safeParse([person({ isDirector: true }), person({ ownershipPercentage: 0, email: "b@example.com" })]).success).toBe(false);
    });
});
