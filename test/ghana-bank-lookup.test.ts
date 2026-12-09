import { describe, expect, it, vi, beforeEach } from "vitest";

const og = vi.hoisted(() => ({
    payoutBanks: vi.fn(async () => [{ code: "300304", name: "GCB Bank Limited" }, { code: "300307", name: "Absa Bank Ghana Ltd" }]),
    accountName: vi.fn(async () => ({ accountName: "KOFI  MENSAH" })),
}));
vi.mock("../src/services/ogateway.service", () => ({ default: og }));
vi.mock("../src/services/fincra.service", () => ({ default: { listBanks: vi.fn(async () => [{ code: "GCB01", name: "GCB Bank" }, { code: "ABS9", name: "ABSA Bank" }, { code: "XYZ", name: "Unknown Rural Bank" }]) } }));
vi.mock("../src/services/provider-routes.service", () => ({ default: { providerFor: vi.fn(async () => "fincra") } }));

import config from "../src/config/env.config";
import bankDirectoryService from "../src/services/bank-directory.service";

describe("Ghana bank account names through OGateway", () => {
    beforeEach(() => { Object.assign(config, { OGATEWAY_API_KEY: "test_key" }); og.accountName.mockClear(); });

    it("offers the lookup and finds OGateway's code for the bank by its name", async () => {
        expect((await bankDirectoryService.list("GHS")).canResolve).toBe(true);
        expect(await bankDirectoryService.resolve("GHS", "GCB01", "1234567890")).toEqual({ accountName: "KOFI MENSAH", accountNumber: "1234567890", bankCode: "GCB01" });
        expect(og.accountName).toHaveBeenCalledWith({ currency: "GHS", accountCode: "300304", accountNumber: "1234567890" });
        await bankDirectoryService.resolve("GHS", "ABS9", "1234567890");
        expect(og.accountName).toHaveBeenLastCalledWith(expect.objectContaining({ accountCode: "300307" }));
    });

    it("says so when OGateway doesn't know the bank, or the account isn't found", async () => {
        await expect(bankDirectoryService.resolve("GHS", "XYZ", "1234567890")).rejects.toMatchObject({ response_code: 400 });
        og.accountName.mockResolvedValueOnce({} as any);
        await expect(bankDirectoryService.resolve("GHS", "GCB01", "1234567890")).rejects.toMatchObject({ response_code: 404 });
    });
});
