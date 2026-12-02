import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Fincra is mocked (its pure helpers are real): 1 KES = ₦12 to us, Fincra charges ₦11.90 + ₦0.10 fee per KES
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return {
        ...actual,
        default: {
            ngnPerGhs: vi.fn(async () => 100),
            ngnPerUnit: vi.fn(async () => 12),
            quote: vi.fn(async (q: any) => ({ reference: "q-ke", sourceAmount: q.amount * 11.9, destinationAmount: q.amount, amountToCharge: q.amount * 12 })),
            mobileMoneyCode: vi.fn(async (_country: string, _currency: string, network: string) => (/m-?pesa/i.test(network) ? "MPESA" : "AIRTEL")),
            ghsMobileMoneyCode: vi.fn(async () => "MTN"),
            listBanks: vi.fn(async () => [{ code: "ZA-FNB", name: "First National Bank", swiftCode: "FIRNZAJJ" }]),
            createPayout: vi.fn(),
            getPayout: vi.fn(async () => null),
            getBalances: vi.fn(async () => { throw new Error("balances unavailable"); }),
        },
    };
});
vi.mock("../src/services/yellowcard.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/yellowcard.service")>();
    return { ...actual, default: { ...(actual as any).default, getRates: vi.fn(async () => ({ rates: [] })) } };
});
vi.mock("../src/services/transaction-limit.service", () => ({
    default: {
        assertAllowed: vi.fn(async () => ({ ngnValue: 12_000 })),
        assertCanTransact: vi.fn(async () => undefined),
        check: vi.fn(async () => ({ allowed: true, ngnValue: 12_000 })),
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

import fincraService from "../src/services/fincra.service";
import fincraWebhookService from "../src/services/fincra-webhook.service";
import TransactionService from "../src/services/transaction.service";
import transactionRepository from "../src/repositories/transaction.repository";
import platformSettingsService from "../src/services/platform-settings.service";
import reconciliationService from "../src/services/reconciliation.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import { ROLE_MAP, fincraCashCode, fincraPayoutInflightCode } from "../src/common/constant";

const fincra = fincraService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const transactionService = new TransactionService();
const ONE_PERCENT = { providerFee: { percent: 1, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, rate: { percent: 0, fixed: 0 }, feeCurrency: "NGN", limits: { min: 0, max: 0 } };

const route = async (routes: Record<string, unknown>) => {
    const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
    await platformSettingsService.updateSettings({ operations: { routes }, pricing: { send: { "NGN-KES@fincra": ONE_PERCENT, "NGN-ZAR@fincra": ONE_PERCENT } } }, admin.id);
};

const send = (userId: string, currency = "KES", country = "KE", destination: Record<string, unknown> = { accountType: "momo", accountName: "Wanjiku Kamau", accountNumber: "0712345678", network: "M-Pesa" }, amount = 1_000) =>
    transactionService.createFincraPayoutTransaction(currency, country, { reason: "bills", amount, destination, pin: TEST_PIN } as any, userId);

describe("Sending other currencies through Fincra", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        fincra.getPayout.mockResolvedValue(null);
        fincra.quote.mockImplementation(async (q: any) => ({ reference: "q-ke", sourceAmount: q.amount * 11.9, destinationAmount: q.amount, amountToCharge: q.amount * 12 }));
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("refuses while KES still goes through YellowCard (the default)", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        await expect(send(user.id)).rejects.toMatchObject({ details: { code: "ROUTE_CHANGED" } });
        expect(fincra.createPayout).not.toHaveBeenCalled();
    });

    it("pays KES to M-Pesa from the NGN balance, books it in flight, and settles on the webhook", async () => {
        await route({ "send:KES": { main: "fincra" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        fincra.createPayout.mockResolvedValue({ reference: "FP_KE_1", status: "processing" });

        const transaction: any = await send(user.id);
        expect(transaction.status).toBe("processing");
        // 1,000 KES × ₦12 = ₦12,000, plus 1% = ₦120
        expect(await walletBalance(user.id)).toBe(50_000 - 12_120);
        expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
            sourceCurrency: "NGN",
            destinationCurrency: "KES",
            amount: 11_900,
            quoteReference: "q-ke",
            paymentDestination: "mobile_money_wallet",
            beneficiary: expect.objectContaining({ accountNumber: "254712345678", mobileMoneyCode: "MPESA", country: "KE" }),
        }));
        expect(await accountBalance(fincraPayoutInflightCode("KES"))).toBe(-12_000);

        await fincraWebhookService.handle({ event: "payout.successful", data: { customerReference: transaction.reference, reference: "FP_KE_1", status: "successful" } });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
        expect(await accountBalance(fincraPayoutInflightCode("KES"))).toBe(0);
        // Fincra took ₦12,000 from the NGN balance
        expect(await accountBalance(fincraCashCode("NGN"))).toBe(50_000 - 12_000);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("refunds the whole charge when Fincra fails the payout", async () => {
        await route({ "send:KES": { main: "fincra" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        fincra.createPayout.mockResolvedValue({ reference: "FP_KE_2", status: "processing" });
        const transaction: any = await send(user.id);

        await fincraWebhookService.handle({ event: "payout.failed", data: { customerReference: transaction.reference, status: "failed", reason: "Wallet not found" } });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("failed");
        expect(await walletBalance(user.id)).toBe(50_000);
        expect(await accountBalance(fincraPayoutInflightCode("KES"))).toBe(0);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("pays a South African bank by Fincra's bank code, and refuses ways Fincra can't pay", async () => {
        await route({ "send:ZAR": { main: "fincra" }, "send:XOF": { main: "fincra" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        fincra.createPayout.mockResolvedValue({ reference: "FP_ZA_1", status: "processing" });

        await send(user.id, "ZAR", "ZA", { accountType: "bank", accountName: "Thabo Nkosi", accountNumber: "62812345678", bank: "First National Bank" }, 100);
        expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
            destinationCurrency: "ZAR",
            paymentDestination: "bank_account",
            beneficiary: expect.objectContaining({ accountNumber: "62812345678", bankCode: "ZA-FNB", bankSwiftCode: "FIRNZAJJ", country: "ZA" }),
        }));
        // ZAR is bank only; XOF is mobile money only
        await expect(send(user.id, "ZAR", "ZA")).rejects.toThrow("can't be sent to mobile money");
        await expect(send(user.id, "XOF", "SN", { accountType: "bank", accountName: "Awa Diop", accountNumber: "SN0123456789", bank: "CBAO" })).rejects.toThrow("can't be sent to a bank account");
    });
});
