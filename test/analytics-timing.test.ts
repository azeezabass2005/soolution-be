import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { walletTransactions, wallets } from "../src/db/schema";
import analyticsService from "../src/services/analytics.service";

describe("Analytics: when people transact", () => {
    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
    });
    afterAll(stopTestDatabase);

    it("groups by Lagos weekday and hour, day of month and month", async () => {
        const user = await createUser();
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, user.id));
        // Monday 2026-12-07 09:30 in Lagos (08:30 UTC)
        await exec().insert(walletTransactions).values({
            wallet: wallet.id, user: user.id, type: "funding", status: "successful", amount: 5000,
            reference: "W-timing-1", balanceBefore: 0, balanceAfter: 5000, currency: "NGN", createdAt: new Date("2026-12-07T08:30:00Z"),
        } as any);
        const t = await analyticsService.timing("2026-12-01", "2026-12-31");
        expect(t.hourly).toEqual([{ dow: 1, hour: 9, count: 1, volume: 5000 }]);
        expect(t.dayOfMonth[6]).toEqual({ day: 7, count: 1, volume: 5000 });
        expect(t.month[11]).toEqual({ month: 12, count: 1, volume: 5000 });
        expect((await analyticsService.timing("2026-11-01", "2026-11-30")).hourly).toEqual([]);
    });
});
