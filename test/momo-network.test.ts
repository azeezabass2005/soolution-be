import { describe, expect, it } from "vitest";
import { pickYellowCardNetwork, yellowCardNetworkLabel } from "../src/utils/momo-network.utils";

// Congo-Brazzaville as YellowCard listed it on 27 Dec: MTN inactive, Airtel active
const congo = [
    { id: "mtn-cg", name: "MTN", status: "inactive", accountNumberType: "phone" },
    { id: "airtel-cg", name: "Airtel", status: "active", accountNumberType: "phone" },
];

describe("pickYellowCardNetwork", () => {
    it("never swaps an inactive chosen network for another one", () => {
        expect(pickYellowCardNetwork(congo, { accountType: "momo", provider: "MTN MoMo" })).toBeUndefined();
        expect(pickYellowCardNetwork(congo, { accountType: "momo", provider: "mtn-cg" })).toBeUndefined();
    });

    it("uses the chosen network when it is active", () => {
        expect(pickYellowCardNetwork(congo, { accountType: "momo", provider: "Airtel Congo" })?.id).toBe("airtel-cg");
        expect(pickYellowCardNetwork(congo, { accountType: "momo", provider: "airtel-cg" })?.id).toBe("airtel-cg");
        const bothUp = congo.map((n) => ({ ...n, status: "active" }));
        expect(pickYellowCardNetwork(bothUp, { accountType: "momo", provider: "MTN MoMo" })?.id).toBe("mtn-cg");
    });

    it("only guesses an unknown name when the country has one network of the type", () => {
        expect(pickYellowCardNetwork(congo, { accountType: "momo", provider: "Some Wallet" })).toBeUndefined();
        const one = [{ id: "only", name: "M-PESA", status: "active", accountNumberType: "phone" }];
        expect(pickYellowCardNetwork(one, { accountType: "momo", provider: "Some Wallet" })?.id).toBe("only");
    });

    it("picks the first active network when none was chosen", () => {
        expect(pickYellowCardNetwork(congo, { accountType: "momo" })?.id).toBe("airtel-cg");
    });
});

import { providerReason } from "../src/services/ghana-account.service";

describe("providerReason", () => {
    it("keeps the provider's own message and field errors", () => {
        const err = Object.assign(new Error("Request failed with status code 400"), { spotflow: { message: "Validation failed", errors: [{ message: "accountName is invalid" }] } });
        expect(providerReason(err)).toBe("Validation failed; accountName is invalid");
        expect(providerReason(new Error("timeout of 15000ms exceeded"))).toBe("timeout of 15000ms exceeded");
    });

    // Botswana as YellowCard lists it: Orange, and Mascom MyZaka as just "Mobile Money"
    const MASCOM = "1d6a7158-ba12-4db4-9ffe-9b2d3de79ea0";
    const botswana = [
        { id: "orange-bw", name: "Orange Money", status: "active", accountNumberType: "phone" },
        { id: MASCOM, name: "Mobile Money", status: "active", accountNumberType: "phone" },
    ];

    it("finds Mascom MyZaka by its YellowCard id, not by name", () => {
        expect(pickYellowCardNetwork(botswana, { accountType: "momo", provider: "Mascom MyZaka" })?.id).toBe(MASCOM);
        expect(pickYellowCardNetwork(botswana, { accountType: "momo", provider: "Orange Money" })?.id).toBe("orange-bw");
        const down = botswana.map((n) => (n.id === MASCOM ? { ...n, status: "inactive" } : n));
        expect(pickYellowCardNetwork(down, { accountType: "momo", provider: "Mascom MyZaka" })).toBeUndefined();
    });

    it("calls it Mascom MyZaka on receipts", () => {
        expect(yellowCardNetworkLabel(botswana[1])).toBe("Mascom MyZaka");
        expect(yellowCardNetworkLabel(botswana[0])).toBe("Orange Money");
    });
});
