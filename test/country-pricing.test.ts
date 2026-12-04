import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/yellowcard.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/yellowcard.service")>();
    return {
        ...actual,
        default: {
            ...(actual as any).default,
            // ₦1,500 per USD and XOF 600 per USD: ₦2.5 per XOF
            getRates: vi.fn(async () => ({ rates: [{ code: "NGN", buy: 1500, sell: 1500 }, { code: "XOF", buy: 600, sell: 600 }] })),
        },
    };
});

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import platformSettingsService from "../src/services/platform-settings.service";
import ycRateService from "../src/services/yc-rate.service";
import { ROLE_MAP } from "../src/common/constant";

const rules = (percent: number) => ({ providerFee: { percent, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, rate: { percent: 0, fixed: 0 }, feeCurrency: "XOF", limits: { min: 0, max: 0 }, tiers: [] });

describe("CFA countries are priced on their own", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { await resetTestDatabase(); await bootstrapLedger(); });

    it("a receive from Benin uses Benin's fee, not the other XOF countries'", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        await platformSettingsService.updateSettings({ pricing: { receive: { "XOF-NGN": rules(2.5), "XOF-NGN-CI": rules(2.5), "XOF-NGN-BJ": rules(0) } } } as any, admin.id);
        expect((await ycRateService.price("receive", "XOF", 1000, "BJ")).feePercent).toBe(0);
        expect((await ycRateService.price("receive", "XOF", 1000, "CI")).feePercent).toBe(2.5);
    });

    it("a country's own row beats a currency-wide row for one provider", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        await platformSettingsService.updateSettings({ pricing: { receive: { "XOF-NGN": rules(2.5), "XOF-NGN@y": rules(2.5), "XOF-NGN-BJ": rules(0) } } } as any, admin.id);
        expect((await ycRateService.price("receive", "XOF", 1000, "BJ")).feePercent).toBe(0);
        // A country's own row for that provider still wins over the country's row
        await platformSettingsService.updateSettings({ pricing: { receive: { "XOF-NGN-BJ@y": rules(1) } } } as any, admin.id);
        expect((await ycRateService.price("receive", "XOF", 1000, "BJ")).feePercent).toBe(1);
    });
});
