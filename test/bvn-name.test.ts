import { describe, expect, it } from "vitest";
import { accountNameFor, bvnNameParts, nameCase, sameName } from "../src/utils/bvn-name.utils";

describe("BVN names", () => {
    it("writes BVN capitals as normal names", () => {
        expect(nameCase("ADA")).toBe("Ada");
        expect(nameCase("  OKAFOR-OBI ")).toBe("Okafor-Obi");
        expect(nameCase("o'neil")).toBe("O'Neil");
        expect(nameCase("CHÍDÍ")).toBe("Chídí");
    });

    it("treats case, accents and spacing as the same name", () => {
        expect(sameName("Okafor", "OKAFOR")).toBe(true);
        expect(sameName("Chídí", "CHIDI")).toBe(true);
        expect(sameName("Chioma", "OKAFOR")).toBe(false);
    });

    it("only keeps a BVN name with both a first and last name", () => {
        expect(bvnNameParts({ firstName: "ADA", otherNames: "CHIOMA", lastName: "OKAFOR" })).toEqual({ firstName: "ADA", middleName: "CHIOMA", lastName: "OKAFOR" });
        expect(bvnNameParts({ firstName: "ADA" })).toEqual({});
    });

    it("opens accounts in the BVN's name when known", () => {
        expect(accountNameFor({ firstName: "Ada", lastName: "Chioma", identity: { firstName: "ADA", lastName: "OKAFOR" } })).toMatchObject({ firstName: "ADA", lastName: "OKAFOR", source: "bvn" });
        expect(accountNameFor({ firstName: "Ada", lastName: "Chioma", identity: {} })).toMatchObject({ firstName: "Ada", lastName: "Chioma", source: "profile" });
    });
});
