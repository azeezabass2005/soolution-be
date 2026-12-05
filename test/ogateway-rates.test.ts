import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.OGATEWAY_API_KEY = "live_test_key"; });

import ogatewayService from "../src/services/ogateway.service";

/** Answers /rates like OGateway: `rate` is destination units per 1 source unit */
const stub = (rates: Record<string, number | "error">) => {
    (ogatewayService as any).rates.clear();
    (ogatewayService as any).client.request = vi.fn(async ({ params }: any) => {
        const value = rates[`${params.source}-${params.destination}`];
        if (value === undefined || value === "error") throw Object.assign(new Error("Request failed"), { response: { status: 400, data: { message: "Pair not supported" } } });
        return { data: { rate: value, convertedAmount: value, source: params.source, destination: params.destination } };
    });
};

describe("OGateway rates", () => {
    it("reads a direct quote as NGN per unit either way round", async () => {
        stub({ "NGN-KES": 0.0866 });
        expect(Math.round(await ogatewayService.ngnPerUnit("KES", "send"))).toBe(Math.round(1 / 0.0866));
        stub({ "KES-NGN": 11.6 });
        expect(await ogatewayService.ngnPerUnit("KES", "receive")).toBe(11.6);
    });

    it("works the rate out through USDT when the pair isn't quoted directly", async () => {
        // ₦1,500 per USDT and KES 129 per USDT: ₦11.63 per KES
        stub({ "NGN-KES": "error", "USDT-NGN": 1500, "USDT-KES": 129 });
        expect(Math.round((await ogatewayService.ngnPerUnit("KES", "send")) * 100) / 100).toBe(11.63);
    });

    it("says so when there's no rate at all", async () => {
        stub({});
        await expect(ogatewayService.ngnPerUnit("KES", "receive")).rejects.toThrow(/Pair not supported|usable/);
    });
});

describe("OGateway converter", () => {
    it("previews with /rates and converts with /converter on the live stage for a live key", async () => {
        const calls: any[] = [];
        (ogatewayService as any).client.request = vi.fn(async (req: any) => {
            calls.push(req);
            return req.url === "/rates"
                ? { data: { rate: 11.6, convertedAmount: 11_600, source: "KES", destination: "NGN" } }
                : { data: { rate: 11.55, convertedAmount: 11_550, source: "KES", destination: "NGN" } };
        });
        expect(await ogatewayService.previewConversion("KES", "NGN", 1_000)).toEqual({ rate: 11.6, convertedAmount: 11_600 });
        expect(await ogatewayService.convert({ source: "KES", destination: "NGN", amount: 1_000 })).toMatchObject({ convertedAmount: 11_550 });
        expect(calls[1]).toMatchObject({ method: "post", url: "/converter", data: { amount: 1_000, source: "KES", destination: "NGN", stage: "live" } });
    });
});
