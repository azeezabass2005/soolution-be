import { describe, expect, it, vi, beforeEach } from "vitest";

const fincra = vi.hoisted(() => ({
    listBanks: vi.fn(async () => [
        { code: "GCB01", name: "GCB Bank", swiftCode: "GHCBGHAC" },
        { code: "AFF1", name: "Affinity Savings and Loans", swiftCode: "AFFIGHAC" },
        { code: "XYZ", name: "Unknown Rural Bank" },
    ]),
    resolveAccount: vi.fn(async () => ({ accountName: "KOFI  MENSAH", accountNumber: "1234567890" })),
}));
vi.mock("../src/services/fincra.service", () => ({ default: fincra }));
vi.mock("../src/services/provider-routes.service", () => ({ default: { providerFor: vi.fn(async () => "yellowcard") } }));

import bankDirectoryService from "../src/services/bank-directory.service";

describe("Ghana banks through Fincra (whoever pays GHS out)", () => {
    beforeEach(() => { fincra.resolveAccount.mockClear(); });

    it("lists Fincra's Ghana banks, Affinity included, and looks up names by the bank's SWIFT code", async () => {
        const list = await bankDirectoryService.list("GHS");
        expect(list.canResolve).toBe(true);
        expect(list.banks.map((b) => b.name)).toContain("Affinity Savings and Loans");
        expect(await bankDirectoryService.resolve("GHS", "GCB01", "1234567890")).toEqual({ accountName: "KOFI MENSAH", accountNumber: "1234567890", bankCode: "GCB01" });
        expect(fincra.resolveAccount).toHaveBeenCalledWith({ currency: "GHS", accountNumber: "1234567890", bankSwiftCode: "GHCBGHAC" });
        // A bank without a SWIFT code: its Fincra code
        await bankDirectoryService.resolve("GHS", "XYZ", "1234567890");
        expect(fincra.resolveAccount).toHaveBeenLastCalledWith({ currency: "GHS", accountNumber: "1234567890", bankCode: "XYZ" });
    });

    it("says so when the bank isn't listed or the account isn't found", async () => {
        await expect(bankDirectoryService.resolve("GHS", "NOPE", "1234567890")).rejects.toMatchObject({ response_code: 400 });
        fincra.resolveAccount.mockResolvedValueOnce({} as any);
        await expect(bankDirectoryService.resolve("GHS", "GCB01", "1234567890")).rejects.toMatchObject({ response_code: 404 });
    });
});
