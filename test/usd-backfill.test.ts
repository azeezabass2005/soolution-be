import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { asc } from "drizzle-orm";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { transactions, usdRateDays } from "../src/db/schema";
import usdRatesService from "../src/services/usd-rates.service";

describe("USD rates for days before we recorded one", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { vi.restoreAllMocks(); await resetTestDatabase(); await bootstrapLedger(); });

    it("fills each earlier day from the market rate, moved by the gap to our first recorded rate", async () => {
        const user = await createUser();
        // Money first moved on 2026-11-27 (Lagos); our own record starts on 2026-11-30
        await exec().insert(transactions).values({ user: user.id, reference: "OLD-1", amount: 10, currency: "KES", fromCurrency: "NGN", detailType: "yellowcard" as any, status: "completed" as any, createdAt: new Date("2026-11-27T09:00:00Z") });
        await exec().insert(usdRateDays).values({ day: "2026-11-30", ngnPerUsd: 1500, source: "yellowcard" });
        // The market: 1,400 on the 30th (so ours is 1500/1400 above it), 1,380 / 1,390 / 1,395 on the days before
        const market: Record<string, number> = { "2026-11-30": 1400, "2026-11-27": 1380, "2026-11-28": 1390, "2026-11-29": 1395 };
        const get = vi.spyOn(axios, "get").mockImplementation(async (url: string) => {
            const day = /@(\d{4}-\d{2}-\d{2})\//.exec(url)?.[1] ?? /\/\/(\d{4}-\d{2}-\d{2})\./.exec(url)?.[1];
            if (!day || !market[day]) throw new Error("not found");
            return { data: { usd: { ngn: market[day] } } } as any;
        });
        expect(await usdRatesService.backfill()).toBe(3);
        const days = await exec().select().from(usdRateDays).orderBy(asc(usdRateDays.day));
        expect(days.map((d) => [d.day, Number(d.ngnPerUsd), d.source])).toEqual([
            ["2026-11-27", 1478.57, "market"],
            ["2026-11-28", 1489.29, "market"],
            ["2026-11-29", 1494.64, "market"],
            ["2026-11-30", 1500, "yellowcard"],
        ]);
        // Each old day now converts at its own rate
        const rateOf = await usdRatesService.rateOf();
        expect(rateOf("2026-11-28T12:00:00Z")).toBe(1489.29);
        // Done once
        get.mockClear();
        expect(await usdRatesService.backfill()).toBe(0);
        expect(get).not.toHaveBeenCalled();
    });
});
