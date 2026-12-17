import { describe, expect, it } from "vitest";
import { cleanStoredMethodSwitches, mergeMethodSwitches, methodSwitchFor, networkIsOff, networkKey, payMethodOf } from "../src/common/provider-routes";
import { customerReason } from "../src/utils/customer-reason.utils";
import { providerPayerName } from "../src/utils/payer-name.utils";

describe("payment option switches", () => {
    it("keeps only what's switched off, and drops a route that's all on again", () => {
        const next = mergeMethodSwitches({}, {
            "receive:TZS@y": { momo: false, bank: true, networksOff: [" Vodacom ", "Vodacom", "Tigo"] },
            "send:XOF-BF@f": { bank: false },
        });
        expect(next).toEqual({ "receive:TZS@y": { momo: false, networksOff: ["Vodacom", "Tigo"] }, "send:XOF-BF@f": { bank: false } });
        expect(mergeMethodSwitches(next, { "receive:TZS@y": { momo: true, networksOff: [] }, "send:XOF-BF@f": null })).toEqual({});
    });

    it("refuses keys, providers and values it can't use", () => {
        expect(() => mergeMethodSwitches({}, { "receive:TZS": { momo: false } })).toThrow(/switch key/);
        expect(() => mergeMethodSwitches({}, { "send:KES@s": { momo: false } })).toThrow(/can't send KES/);
        expect(() => mergeMethodSwitches({}, { "send:KES@y": { momo: "off" } })).toThrow(/on or off/);
        expect(cleanStoredMethodSwitches({ junk: { momo: false }, "send:KES@y": { momo: false, bank: "x" } })).toEqual({ "send:KES@y": { momo: false } });
    });

    it("uses the country's own switches before the currency's", () => {
        const all = { "receive:XOF@y": { bank: false as const }, "receive:XOF-CI@y": { momo: false as const } };
        expect(methodSwitchFor(all, "receive", "XOF", "CI", "yellowcard")).toEqual({ momo: false });
        expect(methodSwitchFor(all, "receive", "XOF", "SN", "yellowcard")).toEqual({ bank: false });
        expect(methodSwitchFor(all, "receive", "XOF", "SN", "fincra")).toEqual({});
    });

    it("matches a network by its name, provider code or spelling", () => {
        expect(networkKey("MTN Momo")).toBe(networkKey("MTN"));
        expect(networkKey("Telecel (Vodafone)")).toBe(networkKey("VOD"));
        expect(networkKey("AirtelTigo")).toBe(networkKey("ATM"));
        expect(networkKey("M-Pesa")).toBe(networkKey("Mpesa"));
        expect(networkIsOff({ networksOff: ["Mpesa"] }, "Safaricom M-Pesa")).toBe(true);
        expect(networkIsOff({ networksOff: ["Mpesa"] }, "Airtel Kenya")).toBe(false);
        expect(payMethodOf("mpesa")).toBe("momo");
        expect(payMethodOf("bank")).toBe("bank");
        expect(payMethodOf("")).toBeNull();
    });
});

describe("what customers are told", () => {
    it("keeps a provider's lookup details out of the reason", () => {
        expect(customerReason("No active channel found for channelType: momo (queried types: momo, p2pmomo), country: TZ, currency: TZS")).toBeNull();
        expect(customerReason("status 400 — Customer's full name is required")).toBe("Customer's full name is required.");
    });

    it("sends a payer's one name as first and last name", () => {
        expect(providerPayerName("Precious")).toBe("Precious Precious");
        expect(providerPayerName("  Ama   Mensah ")).toBe("Ama Mensah");
        expect(providerPayerName("")).toBe("");
    });
});
