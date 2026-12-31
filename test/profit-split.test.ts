import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { transactionDetails, transactions } from "../src/db/schema";
import adminProfitService from "../src/services/admin-profit.service";
import treasuryService from "../src/services/treasury.service";

describe("profit: our fee, the provider's fee and the spread, apart", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { await resetTestDatabase(); await bootstrapLedger(); });

    it("a GHS 40 send through Fincra (30 Dec): our GHS 10 fee, Fincra's GHS 15, and the 3.5% spread", async () => {
        const user = await createUser();
        // As recorded: the user paid ₦8,120.76 (₦4,997.39 for the cedis + ₦3,123.37 fee = GHS 25 at our rate);
        // Fincra charged ₦6,639.04 (GHS 55 = 40 + its GHS 15 fee, at ₦120.70975)
        const [t] = await exec().insert(transactions).values({
            user: user.id, reference: "GHS-40", amount: 40, currency: "GHS", fromCurrency: "NGN", detailType: "fincra" as any, status: "completed" as any,
        }).returning();
        await exec().insert(transactionDetails).values({
            transactionId: t.id, type: "fincra" as any, fromAmount: 8120.76, feeAmount: 3123.37, providerCost: 6639.04,
            providerRate: 120.70975, providerFeePercent: 37.5, markupPercent: 3.5,
        } as any);

        const [row] = await adminProfitService.rows({ userId: user.id, kinds: ["send"] });
        // Profit unchanged: what the user paid less what Fincra charged
        expect(row.profitNgn).toBe(1481.72);
        expect(row.profitPercent).toBe(18.25);
        // Our fee is GHS 10 at our rate, Fincra's is its GHS 15; the spread is the rest of the profit
        expect(row.ourFeeNgn).toBeCloseTo(1249.35, 2);
        expect(row.providerFeeNgn).toBeCloseTo(1874.02, 2);
        expect(row.spreadNgn).toBeCloseTo(232.37, 2);
        expect(row.ourFeeNgn! + row.spreadNgn!).toBeCloseTo(row.profitNgn!, 2);

        // The cards: revenue is only our side; Fincra's fee is shown apart
        const summary = treasuryService.summarize([row], 0);
        expect(summary.revenueNgn).toBe(1481.72);
        expect(summary.feesNgn).toBeCloseTo(1249.35, 2);
        expect(summary.providerFeesNgn).toBeCloseTo(1874.02, 2);
        expect(summary.netProfitNgn).toBe(1481.72);
    });
});
