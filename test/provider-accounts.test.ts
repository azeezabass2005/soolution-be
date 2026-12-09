import { describe, expect, it, vi } from "vitest";
import { DEFAULT_OPERATIONS, OperationsError, mergeOperations } from "../src/common/operations";
import yellowCardService from "../src/services/yellowcard.service";

describe("our provider accounts in admin", () => {
    it("keeps YellowCard's top-up addresses and the hidden dashboard sections, checked", () => {
        const base = structuredClone(DEFAULT_OPERATIONS);
        const next = mergeOperations(base, {
            treasury: { topUpAddresses: [{ coin: "usdt", network: "trc20", address: "TXYZabcdefghijklmnopqrstuvwxyz1234" }] },
            adminDashboard: { hidden: ["revenue", "revenue", "Bad Key!"] },
        });
        expect(next.treasury.topUpAddresses).toEqual([{ provider: "yellowcard", coin: "USDT", network: "TRC20", address: "TXYZabcdefghijklmnopqrstuvwxyz1234" }]);
        expect(next.adminDashboard.hidden).toEqual(["revenue"]);
        expect(() => mergeOperations(base, { treasury: { topUpAddresses: [{ coin: "USDT", network: "TRC20", address: "short" }] } })).toThrow(OperationsError);
    });

    it("lists YellowCard sends, falling back to the older path when the new one isn't there", async () => {
        const get = vi.spyOn(yellowCardService as any, "get")
            .mockRejectedValueOnce(Object.assign(new Error("not found"), { response: { status: 404 } }))
            .mockResolvedValueOnce({ payments: [{ id: "p1" }] });
        const out = await yellowCardService.history("payments", { page: 2 });
        expect(out.items).toEqual([{ id: "p1" }]);
        expect(get.mock.calls.map((c) => c[0])).toEqual(["/sends/", "/payments"]);
        expect(get.mock.calls[0][1]).toMatchObject({ startAt: 20, perPage: 20 });
        get.mockRestore();
    });
});
