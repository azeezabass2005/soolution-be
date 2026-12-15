import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/transaction-limit.service", () => ({
    default: {
        assertAllowed: vi.fn(async () => ({ ngnValue: 10_000 })),
        assertCanTransact: vi.fn(async () => undefined),
        check: vi.fn(async () => ({ allowed: true, ngnValue: 10_000 })),
        withUserLock: vi.fn(async (_userId: string, fn: () => Promise<unknown>) => fn()),
    },
}));
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        emailService = { sendNotificationEmail: vi.fn() };
    },
}));

import config from "../src/config/env.config";
import spotflowService from "../src/services/spotflow.service";
import TransactionService from "../src/services/transaction.service";
import providerRateService from "../src/services/provider-rate.service";
import platformSettingsService from "../src/services/platform-settings.service";
import paymentLinkService from "../src/services/payment-link.service";
import transactionRepository from "../src/repositories/transaction.repository";
import { mergeRoutes } from "../src/common/provider-routes";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { accountBalance, bootstrapLedger, createUser, walletBalance } from "./helpers/fixtures";
import { ROLE_MAP, spotflowCashCode } from "../src/common/constant";

describe("KES through Spotflow's checkout, at the admin's own rate", () => {
    const service = new TransactionService();
    let admin: string;
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.restoreAllMocks();
        Object.assign(config, { SPOTFLOW_SECRET_KEY: "sk_test_spotflow" });
        await resetTestDatabase();
        await bootstrapLedger();
        admin = (await createUser({ role: ROLE_MAP.ADMIN as any })).id;
        // ₦11 per shilling, 1% fee with a ₦50 minimum
        await platformSettingsService.updateSettings({ operations: {
            routes: { "receive:KES": { main: "spotflow" } },
            spotflowRates: { KES: { receive: { rate: 11, fee: { percent: 1, min: 50 } } } },
        } } as any, admin);
    });

    const opens = () => vi.spyOn(spotflowService, "initializePayment").mockResolvedValue({ checkoutUrl: "https://checkout.spotflow.co/abc", paymentCode: "abc", status: "pending" });

    it("only receives (no KES payouts documented), and is priced exactly at the rate and fee set", async () => {
        expect(() => mergeRoutes({}, { "send:KES": { main: "spotflow" } })).toThrow(/can't send KES/);
        const price = await providerRateService.price("receive", "KES", 1000, null, "spotflow");
        expect(price).toMatchObject({ userRate: 11, subtotalNgn: 11_000, feeAmount: 110, totalNgn: 10_890 });
        // Small amounts: the ₦50 minimum
        expect((await providerRateService.price("receive", "KES", 10, null, "spotflow")).feeAmount).toBe(50);
        // Not set: can't be priced
        await platformSettingsService.updateSettings({ operations: { spotflowRates: { KES: { receive: { rate: 0 } } } } } as any, admin);
        await expect(providerRateService.price("receive", "KES", 1000, null, "spotflow")).rejects.toThrow(/isn't set/);
    });

    it("a top-up opens Spotflow's page and credits the wallet once Spotflow confirms the full amount", async () => {
        const user = await createUser();
        const init = opens();
        const tx: any = await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 1000, topUp: true }, user.id);
        expect(tx.checkoutUrl).toBe("https://checkout.spotflow.co/abc");
        expect(init).toHaveBeenCalledWith(expect.objectContaining({ currency: "KES", amount: 1000, customer: expect.objectContaining({ email: user.email }) }));
        const reference = (init.mock.calls[0][0] as any).reference;

        // Still pending at Spotflow: nothing happens
        const verify = vi.spyOn(spotflowService, "verifyPayment").mockResolvedValueOnce({ reference, status: "pending", amount: 1000, currency: "KES" });
        expect((await service.handleSpotflowPayment(reference)).outcome).toBe("ignored");

        verify.mockResolvedValue({ reference, status: "successful", amount: 1000, currency: "KES" });
        expect((await service.handleSpotflowPayment(reference)).outcome).toBe("credited");
        // A repeated webhook credits nothing more
        expect((await service.handleSpotflowPayment(reference)).outcome).toBe("ignored");
        expect(await walletBalance(user.id)).toBe(10_890);
        expect(await accountBalance(spotflowCashCode("KES"))).toBe(11_000);
        expect((await transactionRepository.findById(tx.id))?.status).toBe("completed");
    });

    it("a different amount is left for a person; a failed payment is marked failed", async () => {
        const user = await createUser();
        const init = opens();
        await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 500, topUp: true }, user.id);
        const first = (init.mock.calls[0][0] as any).reference;
        vi.spyOn(spotflowService, "verifyPayment").mockResolvedValueOnce({ reference: first, status: "successful", amount: 50, currency: "KES" });
        expect(await service.handleSpotflowPayment(first)).toMatchObject({ outcome: "ignored", note: "amount mismatch" });
        expect(await walletBalance(user.id)).toBe(0);

        const second: any = await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 700, topUp: true }, user.id);
        const ref = (init.mock.calls[1][0] as any).reference;
        vi.spyOn(spotflowService, "verifyPayment").mockResolvedValueOnce({ reference: ref, status: "failed", amount: 700, currency: "KES" });
        expect((await service.handleSpotflowPayment(ref)).outcome).toBe("failed");
        expect((await transactionRepository.findById(second.id))?.status).toBe("failed");
    });

    it("payment links in KES are paid on Spotflow's page, mobile money only", async () => {
        const owner = await createUser();
        const link: any = await paymentLinkService.create(owner.id, { currency: "KES", amount: 2000, usage: "reusable" } as any);
        const shown: any = await paymentLinkService.getPublic(link.slug);
        expect(shown).toMatchObject({ checkout: true, methods: ["momo"] });
        const init = opens();
        const payment: any = await paymentLinkService.pay(link.slug, { method: "checkout", momoName: "Wanjiku Payer", momoNumber: "0712345678", email: "w@example.test" } as any);
        expect(payment.checkoutUrl).toBe("https://checkout.spotflow.co/abc");
        expect(init).toHaveBeenCalledWith(expect.objectContaining({ currency: "KES", amount: 2000, customer: expect.objectContaining({ name: "Wanjiku Payer", email: "w@example.test", phoneNumber: "+254712345678" }) }));
    });
});
