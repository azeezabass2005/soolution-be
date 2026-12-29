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
import transactionDetailRepository from "../src/repositories/transaction-detail.repository";
import transactionRepository from "../src/repositories/transaction.repository";
import { mergeRoutes } from "../src/common/provider-routes";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import { ROLE_MAP, spotflowCashCode, spotflowPayoutInflightCode } from "../src/common/constant";
import { SpotflowError } from "../src/services/spotflow.service";
import reconciliationService from "../src/services/reconciliation.service";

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

    it("can be routed KES both ways (not other currencies), and is priced exactly at the rate and fee set", async () => {
        expect(() => mergeRoutes({}, { "send:KES": { main: "spotflow" } })).not.toThrow();
        expect(() => mergeRoutes({}, { "send:UGX": { main: "spotflow" } })).toThrow(/can't send UGX/);
        const price = await providerRateService.price("receive", "KES", 1000, null, "spotflow");
        expect(price).toMatchObject({ userRate: 11, subtotalNgn: 11_000, feeAmount: 110, totalNgn: 10_890 });
        // Small amounts: the ₦50 minimum
        expect((await providerRateService.price("receive", "KES", 10, null, "spotflow")).feeAmount).toBe(50);
        // Not set: can't be priced
        await platformSettingsService.updateSettings({ operations: { spotflowRates: { KES: { receive: { rate: 0 } } } } } as any, admin);
        await expect(providerRateService.price("receive", "KES", 1000, null, "spotflow")).rejects.toThrow(/isn't set/);
    });

    it("prices a customer at their own rate when an admin moved it, and everyone else at the standard rate", async () => {
        const { withUserRates } = await import("../src/common/user-rates");
        // +10% on KES receives for this customer: ₦12.10 a shilling instead of ₦11
        const better = await withUserRates([{ direction: "receive", market: "KES", percent: 10 }], () => providerRateService.price("receive", "KES", 1000, null, "spotflow"));
        expect(better).toMatchObject({ userRate: 12.1, subtotalNgn: 12_100, feeAmount: 121, totalNgn: 11_979 });
        // A send change doesn't touch receives; nothing set is the standard rate
        expect((await withUserRates([{ direction: "send", market: "*", percent: 10 }], () => providerRateService.price("receive", "KES", 1000, null, "spotflow"))).userRate).toBe(11);
        expect((await providerRateService.price("receive", "KES", 1000, null, "spotflow")).userRate).toBe(11);
    });

    it("a payment link is priced at its owner's rate", async () => {
        const { default: userRepository } = await import("../src/repositories/user.repository");
        const owner = await createUser();
        await userRepository.update(owner.id, { rateAdjustments: [{ direction: "both", market: "*", percent: -5 }] } as any);
        const link: any = await paymentLinkService.create(owner.id, { currency: "KES", amount: 1000 } as any);
        opens();
        const payment: any = await paymentLinkService.pay(link.slug, { method: "checkout", momoName: "Wanjiku Payer", momoNumber: "0712345678" } as any);
        const stored: any = await transactionRepository.findByReference(payment.reference);
        // ₦11 less 5% = ₦10.45 a shilling
        expect(Number(stored.lockedRate)).toBeCloseTo(10.45, 6);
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

    it("stops asking Spotflow about a checkout it still has no record of after two days", async () => {
        const user = await createUser();
        opens();
        const created: any = await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 500, topUp: true }, user.id);
        const detail = await transactionDetailRepository.findByTransactionId(created.id);
        const verify = vi.spyOn(spotflowService, "verifyPayment").mockResolvedValue(null);
        // Recent: maybe not there yet
        expect(await service.handleSpotflowPayment(detail!.providerReference!)).toMatchObject({ note: "not found at Spotflow yet" });
        await transactionRepository.update(created.id, { initiatedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } as any);
        expect(await service.handleSpotflowPayment(detail!.providerReference!)).toMatchObject({ note: "never paid" });
        expect((await transactionRepository.findById(created.id))?.status).toBe("failed");
        verify.mockClear();
        expect(await service.handleSpotflowPayment(detail!.providerReference!)).toMatchObject({ note: "already flagged" });
        expect(verify).not.toHaveBeenCalled();
    });

    it("a different amount is left for a person; a failed payment is marked failed", async () => {
        const user = await createUser();
        const init = opens();
        await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 500, topUp: true }, user.id);
        const first = (init.mock.calls[0][0] as any).reference;
        vi.spyOn(spotflowService, "verifyPayment").mockResolvedValueOnce({ reference: first, status: "successful", amount: 50, currency: "KES" });
        expect(await service.handleSpotflowPayment(first)).toMatchObject({ outcome: "ignored", note: "amount mismatch" });
        // Flagged once: later checks (every sweep) don't ask Spotflow again or alert the team again
        const verify = vi.spyOn(spotflowService, "verifyPayment");
        verify.mockClear();
        expect(await service.handleSpotflowPayment(first)).toMatchObject({ outcome: "ignored", note: "already flagged" });
        expect(verify).not.toHaveBeenCalled();
        expect(await walletBalance(user.id)).toBe(0);

        const second: any = await service.collectThroughRoute("spotflow", { fromCurrency: "KES", amount: 700, topUp: true }, user.id);
        const ref = (init.mock.calls[1][0] as any).reference;
        vi.spyOn(spotflowService, "verifyPayment").mockResolvedValueOnce({ reference: ref, status: "failed", amount: 700, currency: "KES" });
        expect((await service.handleSpotflowPayment(ref)).outcome).toBe("failed");
        expect((await transactionRepository.findById(second.id))?.status).toBe("failed");
    });

    it("an edited KES link (Spotflow) takes whole shillings only and charges the new amount", async () => {
        const owner = await createUser();
        const link: any = await paymentLinkService.create(owner.id, { currency: "KES", amount: 2000, usage: "single" } as any);
        expect(link.usage).toBe("reusable");
        await expect(paymentLinkService.update(owner.id, link.id, { amount: 2500.5 })).rejects.toMatchObject({ response_code: 400 });
        expect(await paymentLinkService.update(owner.id, link.id, { amount: 2500 })).toMatchObject({ amount: 2500 });
        const init = opens();
        await paymentLinkService.pay(link.slug, { method: "checkout", momoName: "Wanjiku Payer", momoNumber: "0712345678" } as any);
        expect((init.mock.calls.at(-1)![0] as any).amount).toBe(2500);
    });

    it("payment links in KES are paid on Spotflow's page, mobile money only", async () => {
        const owner = await createUser();
        const link: any = await paymentLinkService.create(owner.id, { currency: "KES", amount: 2000, usage: "reusable" } as any);
        const shown: any = await paymentLinkService.getPublic(link.slug);
        expect(shown).toMatchObject({ checkout: true, methods: ["momo"] });
        const init = opens();
        const payment: any = await paymentLinkService.pay(link.slug, { method: "checkout", momoName: "Wanjiku Payer", momoNumber: "0712345678", email: "w@tests.solutionpay.co" } as any);
        expect(payment.checkoutUrl).toBe("https://checkout.spotflow.co/abc");
        expect(init).toHaveBeenCalledWith(expect.objectContaining({ currency: "KES", amount: 2000, customer: expect.objectContaining({ name: "Wanjiku Payer", email: "w@tests.solutionpay.co", phoneNumber: "+254712345678" }) }));
    });
});


describe("KES sends through Spotflow, to M-Pesa and Airtel, at the admin's own rate", () => {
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
        // ₦12 per shilling, 1% fee
        await platformSettingsService.updateSettings({ operations: {
            routes: { "send:KES": { main: "spotflow" } },
            spotflowRates: { KES: { send: { rate: 12, fee: { percent: 1 } } } },
        } } as any, admin);
        vi.spyOn(spotflowService, "transferBanks").mockResolvedValue([{ code: "SAFKE", name: "Safaricom M-Pesa" }, { code: "AIRTELKE", name: "Airtel Kenya" }]);
        (spotflowService as any).kesOperators = null;
    });

    const payment = (network = "Mpesa", amount = 1_000) => ({
        reason: "bills", amount, pin: TEST_PIN, toCurrency: "KES",
        destination: { accountType: "momo", accountName: "Wanjiku Kamau", accountNumber: "0712345678", network, country: "KE" },
    });

    it("pays from our KES balance at Spotflow, and settles once Spotflow says it's done", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        const transfer = vi.spyOn(spotflowService, "transfer").mockResolvedValue({ status: "PENDING", spotflowReference: "sf-1" });

        const transaction: any = await service.sendThroughRoute("spotflow", payment(), user.id);
        expect(transaction.status).toBe("processing");
        // 1,000 KES × ₦12 = ₦12,000, plus 1% = ₦120
        expect(await walletBalance(user.id)).toBe(50_000 - 12_120);
        const sent = transfer.mock.calls[0][0];
        expect(sent).toMatchObject({ currency: "KES", amount: 1_000, bankCode: "SAFKE", accountNumber: "254712345678", accountName: "Wanjiku Kamau" });
        expect(sent.reference).toMatch(/^[0-9a-f-]{36}$/);
        expect(await accountBalance(spotflowPayoutInflightCode("KES"))).toBe(-12_000);

        // The sync asks Spotflow by our reference
        const lookup = vi.spyOn(spotflowService, "getTransfer").mockResolvedValue({ reference: sent.reference, status: "SUCCESSFUL" });
        await service.pollGhsStatus(transaction.id);
        await service.pollGhsStatus(transaction.id);
        expect(lookup).toHaveBeenCalledWith(sent.reference);
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
        expect(await accountBalance(spotflowPayoutInflightCode("KES"))).toBe(0);
        expect(await accountBalance(spotflowCashCode("KES"))).toBe(-12_000);
        expect(await walletBalance(user.id)).toBe(50_000 - 12_120);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("refunds the whole charge when Spotflow fails it", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        vi.spyOn(spotflowService, "transfer").mockResolvedValue({ status: "PENDING" });
        const transaction: any = await service.sendThroughRoute("spotflow", payment("Airtel Kenya"), user.id);
        vi.spyOn(spotflowService, "getTransfer").mockResolvedValue({ status: "FAILED" });
        await service.pollGhsStatus(transaction.id);
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("failed");
        expect(await walletBalance(user.id)).toBe(50_000);
        expect(await accountBalance(spotflowPayoutInflightCode("KES"))).toBe(0);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("refunds straight away when Spotflow refuses the transfer", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        vi.spyOn(spotflowService, "transfer").mockRejectedValue(new SpotflowError("Invalid destination account", 400));
        await expect(service.sendThroughRoute("spotflow", payment(), user.id)).rejects.toMatchObject({ details: { code: "PROVIDER_REJECTED" } });
        expect(await walletBalance(user.id)).toBe(50_000);
    });

    it("pays only M-Pesa and Airtel, mobile money only, in whole shillings", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        const transfer = vi.spyOn(spotflowService, "transfer");
        await expect(service.sendThroughRoute("spotflow", payment("Telkom Kenya"), user.id)).rejects.toMatchObject({ details: { code: "NETWORK_OFF" } });
        await expect(service.sendThroughRoute("spotflow", { ...payment(), destination: { ...payment().destination, accountType: "bank" } }, user.id)).rejects.toThrow(/mobile money/);
        await expect(service.sendThroughRoute("spotflow", payment("Mpesa", 100.5), user.id)).rejects.toThrow(/whole units/);
        expect(transfer).not.toHaveBeenCalled();
        expect(await walletBalance(user.id)).toBe(50_000);
    });
});


describe("Spotflow KES checkouts left unpaid", () => {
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
        await platformSettingsService.updateSettings({ operations: {
            routes: { "receive:KES": { main: "spotflow" } },
            spotflowRates: { KES: { receive: { rate: 11, fee: { percent: 1, min: 50 } } } },
        } } as any, admin);
    });

    it("fail after 30 minutes, and are still credited if paid later", async () => {
        const user = await createUser();
        vi.spyOn(spotflowService, "initializePayment").mockResolvedValue({ checkoutUrl: "https://checkout.spotflow.co/x", paymentCode: "x", status: "pending" });
        const tx: any = await service.createSpotflowCollectionTransaction("KES", { amount: 1000, topUp: true }, user.id);
        const verify = vi.spyOn(spotflowService, "verifyPayment").mockResolvedValue({ status: "pending" } as any);

        await service.pollGhsStatus(tx.id);
        expect((await transactionRepository.findById(tx.id))?.status).toBe("processing");

        const { exec } = await import("../src/repositories/utils");
        const { transactions } = await import("../src/db/schema");
        const { eq } = await import("drizzle-orm");
        await exec().update(transactions).set({ createdAt: new Date(Date.now() - 31 * 60_000) }).where(eq(transactions.id, tx.id));
        await service.pollGhsStatus(tx.id);
        expect((await transactionRepository.findById(tx.id))?.status).toBe("failed");

        // Paid after all: the sync finds it and credits the wallet
        verify.mockResolvedValue({ status: "successful", amount: 1000, currency: "KES" } as any);
        expect((await service.syncSpotflowCheckouts()).credited).toBe(1);
        expect((await transactionRepository.findById(tx.id))?.status).toBe("completed");
        expect(await walletBalance(user.id)).toBe(10_890);
    });
});
