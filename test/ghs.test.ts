import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Fincra is mocked (its pure helpers are real); 1 GHS = ₦100, no markup, 1.5% fee
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return {
        ...actual,
        default: {
            ngnPerGhs: vi.fn(async () => 100),
            // Fincra's cost for the exact amount: ₦99/GHS plus a ₦0.50/GHS fee
            quote: vi.fn(async (q: any) => ({ reference: "q-1", sourceAmount: q.amount * 99, destinationAmount: q.amount, amountToCharge: q.amount * 99.5 })),
            ghsMobileMoneyCode: vi.fn(async (network: string) => (network === "MTN" ? "MTN" : "AIRTEL")),
            listBanks: vi.fn(async () => [{ code: "GH-ACCESS", name: "Access Bank Ghana", swiftCode: "ABNGGHAC" }]),
            createPayout: vi.fn(),
            getPayout: vi.fn(async () => null),
            createCheckout: vi.fn(),
            getCheckout: vi.fn(),
            directCharge: vi.fn(),
            authorizeCharge: vi.fn(),
            getChargeByReference: vi.fn(),
            convert: vi.fn(),
            getConversion: vi.fn(),
            getBalances: vi.fn(async () => { throw new Error("balances unavailable"); }),
        },
    };
});
// YellowCard isn't part of these tests: no live calls (the rates feed also prices its currencies)
vi.mock("../src/services/yellowcard.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/yellowcard.service")>();
    return {
        ...actual,
        default: {
            ...(actual as any).default,
            getRates: vi.fn(async () => ({ rates: [] })),
            getImpliedRate: vi.fn(async () => { throw new Error("YellowCard isn't used here"); }),
        },
    };
});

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

import crypto from "crypto";
import fincraService, { toNgnPerGhs } from "../src/services/fincra.service";
import fincraWebhookService from "../src/services/fincra-webhook.service";
import TransactionService from "../src/services/transaction.service";
import paymentLinkService from "../src/services/payment-link.service";
import transactionRepository from "../src/repositories/transaction.repository";
import walletRepository from "../src/repositories/wallet.repository";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import reconciliationService from "../src/services/reconciliation.service";
import { eq } from "drizzle-orm";
import { exec } from "../src/repositories/utils";
import { notifications, transactions } from "../src/db/schema";
import { SYSTEM_ACCOUNT_CODES, fincraCashCode, fincraPayoutInflightCode } from "../src/common/constant";

const fincra = fincraService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const transactionService = new TransactionService();

const send = (userId: string, overrides: Record<string, unknown> = {}) =>
    transactionService.createGhsPayoutTransaction({
        reason: "bills",
        amount: 100,
        fromCurrency: "NGN",
        toCurrency: "GHS",
        destination: { accountType: "momo", accountName: "Kofi Mensah", accountNumber: "0241234567", network: "MTN" },
        pin: TEST_PIN,
        ...overrides,
    } as any, userId);

describe("GHS through Fincra", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        fincra.getPayout.mockResolvedValue(null);
        // Direct charge isn't enabled unless a test says so: payments fall back to the checkout page
        fincra.directCharge.mockRejectedValue(new Error("Direct charge is not enabled for this business"));
        fincra.quote.mockImplementation(async (q: any) => ({ reference: "q-1", sourceAmount: q.amount * 99, destinationAmount: q.amount, amountToCharge: q.amount * 99.5 }));
        await resetTestDatabase();
        await bootstrapLedger();
    });

    describe("sending to mobile money", () => {
        it("charges NGN at the rate plus the fee, and pays out from the NGN balance at Fincra's quote", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_1", status: "processing" });

            const transaction: any = await send(user.id);
            expect(transaction.status).toBe("processing");
            // 100 GHS × ₦100 = ₦10,000, plus 1.5% = ₦150
            expect(await walletBalance(user.id)).toBe(39_850);
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
                customerReference: transaction.reference,
                sourceCurrency: "NGN",
                destinationCurrency: "GHS",
                amount: 9_900, // the quote's NGN source amount
                quoteReference: "q-1",
                paymentDestination: "mobile_money_wallet",
                beneficiary: expect.objectContaining({ accountNumber: "233241234567", mobileMoneyCode: "MTN", firstName: "Kofi", lastName: "Mensah", country: "GH" }),
            }));
            expect(await accountBalance(fincraPayoutInflightCode("GHS"))).toBe(-10_000);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(150);

            const success = { event: "payout.successful", data: { customerReference: transaction.reference, reference: "FP_GH_1", status: "successful" } };
            await Promise.all([fincraWebhookService.handle(success), fincraWebhookService.handle(success)]);
            expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
            expect(await accountBalance(fincraPayoutInflightCode("GHS"))).toBe(0);
            expect(await accountBalance(fincraCashCode("GHS"))).toBe(0);
            // Fincra took ₦9,950 from the NGN balance; ₦50 of the ₦10,000 is spread
            expect(await accountBalance(fincraCashCode("NGN"))).toBe(50_000 - 9_950);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(200);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("refunds the whole charge once when the payout fails", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_2", status: "processing" });
            const transaction: any = await send(user.id);

            const failed = { event: "payout.failed", data: { customerReference: transaction.reference, status: "failed", reason: "Wallet not found" } };
            await Promise.all([fincraWebhookService.handle(failed), fincraWebhookService.handle(failed)]);
            expect((await transactionRepository.findById(transaction.id))?.status).toBe("failed");
            expect(await walletBalance(user.id)).toBe(50_000);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("never refunds a payout Fincra already reported as paid", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_4", status: "processing" });
            const transaction: any = await send(user.id);

            const event = (status: string) => ({ event: `payout.${status}`, data: { customerReference: transaction.reference, status } });
            await fincraWebhookService.handle(event("successful"));
            await Promise.all([fincraWebhookService.handle(event("failed")), fincraWebhookService.handle(event("successful"))]);
            expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
            expect(await walletBalance(user.id)).toBe(39_850);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("prices with the admin's rate buffer and fees for the pair", async () => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS": {
                rate: { percent: 2, fixed: 1 },                              // ₦100 → ₦103 per GHS
                providerFee: { percent: 0, fixed: 0, min: 0, cap: 0 },
                platformFee: { percent: 1, fixed: 0.5, min: 0, cap: 2 },     // 1% + GHS 0.50, at most GHS 2
            } } } }, "00000000-0000-4000-8000-000000000001");
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_P", status: "processing" });

            await send(user.id);
            // 100 GHS × ₦103 = ₦10,300; fee 1% of GHS 100 + GHS 0.50 = GHS 1.50, at the user's rate ₦154.50
            expect(await walletBalance(user.id)).toBe(50_000 - 10_454.5);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(154.5);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("keeps an older config's fee amounts in NGN", async () => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS": {
                rate: { percent: 2, fixed: 1 },
                providerFee: { percent: 0, fixed: 0, min: 0, cap: 0 },
                platformFee: { percent: 1, fixed: 50, min: 0, cap: 200 },    // 1% + ₦50, at most ₦200
                feeCurrency: "NGN",
            } } } }, "00000000-0000-4000-8000-000000000001");
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_N", status: "processing" });
            await send(user.id);
            // 100 GHS × ₦103 = ₦10,300; fee min(103 + 50, 200) = ₦153
            expect(await walletBalance(user.id)).toBe(50_000 - 10_453);
        });

        it("refuses an amount outside the admin's per-transaction limits, before charging", async () => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS": { limits: { min: 0, max: 50 } } } } }, "00000000-0000-4000-8000-000000000001");
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            await expect(send(user.id)).rejects.toMatchObject({ response_code: 400, message: "The most you can do in one transaction is GHS 50." });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(50_000);
        });

        it("refuses before charging when Fincra's cost is above what the user would pay", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            fincra.quote.mockResolvedValue({ reference: "q-2", sourceAmount: 10_200, destinationAmount: 100, amountToCharge: 10_250 });
            await expect(send(user.id)).rejects.toMatchObject({ response_code: 409 });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(50_000);
        });

        it("refunds at once when Fincra refuses the payout", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            const { FincraError } = await import("../src/services/fincra.service");
            fincra.createPayout.mockRejectedValue(new FincraError("Invalid account number", 422));

            await expect(send(user.id)).rejects.toMatchObject({ response_code: 400 });
            expect(await walletBalance(user.id)).toBe(50_000);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("keeps the payout waiting (not refunded) when Fincra's balance is too low", async () => {
            const { default: payoutHoldsService } = await import("../src/services/payout-holds.service");
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            const { FincraError } = await import("../src/services/fincra.service");
            fincra.createPayout.mockRejectedValue(new FincraError("Insufficient balance", 422));

            const tx: any = await send(user.id);
            expect(tx.status).toBe("waiting_for_funds");
            expect(await walletBalance(user.id)).toBeLessThan(50_000);
            expect(await exec().select().from(notifications).where(eq(notifications.user, user.id))).toEqual([]);
            const waiting = await payoutHoldsService.waitingForLiquidity();
            expect(waiting.count).toBe(1);
            expect(waiting.holds[0].payload).toMatchObject({ waitingFor: "liquidity", provider: "fincra" });
        });

        it("keeps Ghana bank sends to beta users: anyone else is refused before anything is charged", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            await expect(send(user.id, { destination: { accountType: "bank", accountName: "Ama Owusu", accountNumber: "1234567890123", bank: "ABNGGHAC" } }))
                .rejects.toMatchObject({ details: { code: "FEATURE_UNAVAILABLE", feature: "ghs_bank_send" } });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(50_000);
        });

        it("pays a Ghana bank by Fincra's code and SWIFT code", async () => {
            const user = await createUser({ betaTester: true } as any);
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_3", status: "processing" });
            await send(user.id, { destination: { accountType: "bank", accountName: "Ama Owusu", accountNumber: "1234567890123", bank: "ABNGGHAC" } });
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
                paymentDestination: "bank_account",
                beneficiary: expect.objectContaining({ accountNumber: "1234567890123", bankCode: "GH-ACCESS", bankSwiftCode: "ABNGGHAC" }),
            }));
        });

        it("finds a bank picked from the built-in Ghana list by name", async () => {
            const user = await createUser({ betaTester: true } as any);
            await fundWallet(user.id, 50_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_4", status: "processing" });
            await send(user.id, { destination: { accountType: "bank", accountName: "Ama Owusu", accountNumber: "1234567890123", bank: "Access Bank Ghana Limited" } });
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
                beneficiary: expect.objectContaining({ bankCode: "GH-ACCESS" }),
            }));
        });

        it("offers the built-in Ghana bank list when the provider's is empty or down", async () => {
            const { default: bankDirectory } = await import("../src/services/bank-directory.service");
            fincra.listBanks.mockResolvedValueOnce([]);
            const empty = await bankDirectory.list("GHS");
            expect(empty.banks.length).toBeGreaterThan(20);
            expect(empty.banks.map((b) => b.name)).toContain("GCB Bank");
            (bankDirectory as any).cache.clear();
            fincra.listBanks.mockRejectedValueOnce(new Error("down"));
            expect((await bankDirectory.list("GHS")).banks.length).toBeGreaterThan(20);
            (bankDirectory as any).cache.clear();
        });

        it("checks the number and network before charging anything", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            await expect(send(user.id, { destination: { accountType: "momo", accountName: "Kofi", accountNumber: "12", network: "MTN" } })).rejects.toMatchObject({ response_code: 400 });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(50_000);
        });
    });

    describe("manual GHS sends (from ₦500,000, no fee, paid by ops)", () => {
        const manual = (userId: string, amount: number) => transactionService.createManualGhsSend({
            reason: "bills",
            amount,
            destination: { accountType: "bank", accountName: "Kofi Mensah", accountNumber: "1234567890", bank: "GCB Bank" },
            pin: TEST_PIN,
        }, userId);
        const ADMIN = "00000000-0000-4000-8000-000000000001";
        const setManual = async (manual: Record<string, unknown>) => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ operations: { manual } }, ADMIN);
        };
        // Open around the clock at ₦100 per cedi unless a test says otherwise
        beforeEach(() => setManual({ rates: { GHS: 100 }, days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "23:59", closedDates: [] }));

        it("holds the naira at the admin's manual rate with no fee, and returns it if ops rejects", async () => {
            const { default: walletSendService } = await import("../src/services/wallet-send.service");
            const user = await createUser();
            await fundWallet(user.id, 600_000);
            // 5,000 GHS at ₦100 = ₦500,000, the minimum
            const transaction: any = await manual(user.id, 5_000);
            expect(transaction).toMatchObject({ status: "awaiting_confirmation", amount: 5_000, currency: "GHS", detailType: "bank_transfer" });
            expect(transaction.details).toMatchObject({ fundingCurrency: "NGN", fundingAmount: 500_000, fundingFee: 0, feeAmount: 0 });
            expect(await walletBalance(user.id)).toBe(100_000);
            expect(await accountBalance("MANUAL_PAYOUT_PENDING_NGN")).toBe(500_000);
            expect(fincra.createPayout).not.toHaveBeenCalled();

            await transactionService.rejectManualTransaction(transaction.id, "Recipient bank details were wrong");
            expect(await walletBalance(user.id)).toBe(600_000);
            expect(await accountBalance("MANUAL_PAYOUT_PENDING_NGN")).toBe(0);

            // A second one completed by ops: the naira moves to the NGN position
            const paid: any = await manual(user.id, 5_500);
            await walletSendService.completeManualPayout(paid.id);
            expect(await walletBalance(user.id)).toBe(50_000);
            expect(await accountBalance("MANUAL_PAYOUT_PENDING_NGN")).toBe(0);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("refuses amounts under ₦500,000, before charging", async () => {
            const user = await createUser();
            await fundWallet(user.id, 600_000);
            await expect(manual(user.id, 4_999)).rejects.toMatchObject({ response_code: 400, message: "Manual payments start at ₦500,000. For smaller amounts, use instant." });
            expect(await walletBalance(user.id)).toBe(600_000);
        });

        it("prices from the admin's manual rate, not Fincra's", async () => {
            await setManual({ rates: { GHS: 110 } });                 // Fincra says ₦100
            const user = await createUser();
            await fundWallet(user.id, 600_000);
            const transaction: any = await manual(user.id, 5_000);
            expect(transaction.details).toMatchObject({ fundingAmount: 550_000, feeAmount: 0 });
            expect(Number(transaction.lockedRate)).toBe(110);
            expect(await walletBalance(user.id)).toBe(50_000);
        });

        it("refuses outside the manual hours, and when no manual rate is set", async () => {
            const user = await createUser();
            await fundWallet(user.id, 600_000);
            await setManual({ days: [] });
            await expect(manual(user.id, 5_000)).rejects.toMatchObject({ response_code: 400, details: { code: "MANUAL_CLOSED" } });
            await setManual({ days: [0, 1, 2, 3, 4, 5, 6], rates: {} });
            await expect(manual(user.id, 5_000)).rejects.toMatchObject({ response_code: 400, details: { code: "MANUAL_UNAVAILABLE" } });
            expect(await walletBalance(user.id)).toBe(600_000);
        });

        it("refuses when the wallet can't cover it", async () => {
            const user = await createUser();
            await fundWallet(user.id, 400_000);
            await expect(manual(user.id, 5_000)).rejects.toBeTruthy();
            expect(await walletBalance(user.id)).toBe(400_000);
        });

        it("lets users save both bank and mobile money GHS beneficiaries", async () => {
            const { default: beneficiaryService } = await import("../src/services/beneficiary.service");
            const user = await createUser();
            const bank = await beneficiaryService.create(user.id, {
                currency: "GHS",
                kind: "bank",
                bankName: "GCB Bank",
                bankCode: "GCB Bank",
                accountNumber: "1234567890123",
                accountName: "Ama Owusu",
            });
            expect(bank).toMatchObject({ currency: "GHS", kind: "bank", bankName: "GCB Bank", accountNumber: "1234567890123" });

            const momo = await beneficiaryService.create(user.id, {
                currency: "GHS",
                kind: "momo",
                momoNetwork: "MTN Momo",
                momoNumber: "+233241234567",
                momoName: "Kofi Mensah",
            });
            expect(momo).toMatchObject({ currency: "GHS", kind: "momo", momoNetwork: "MTN Momo" });

            await expect(beneficiaryService.create(user.id, {
                currency: "SLL",
                kind: "bank",
                bankName: "Sierra Bank",
                accountNumber: "1234567890",
                accountName: "Mariama",
            })).rejects.toMatchObject({ response_code: 400, message: "SLL payouts go to mobile money only" });
        });
    });

    describe("receiving through a payment link", () => {
        const pay = async () => {
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", amount: 100, usage: "reusable" });
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/abc", reference: "fcr-p-1" });
            const payment: any = await paymentLinkService.pay(link.slug, {
                method: "momo", momoNetwork: "MTN Momo", momoNumber: "0241234567", momoName: "Kwame Asante", email: "kwame@tests.solutionpay.co",
            });
            return { owner, link, payment };
        };

        it("deletes a link: gone from the owner's list and for payers, but not while someone is paying", async () => {
            const { owner, link, payment } = await pay();
            // A payment is in flight: deleting would pull the payer's status page from under them
            await expect(paymentLinkService.remove(owner.id, link.id)).rejects.toMatchObject({ response_code: 409 });
            await exec().update(transactions).set({ status: "failed" as any }).where(eq(transactions.reference, payment.reference));

            // Someone else can't delete it
            await expect(paymentLinkService.remove((await createUser()).id, link.id)).rejects.toMatchObject({ response_code: 404 });

            expect(await paymentLinkService.remove(owner.id, link.id)).toEqual({ id: link.id });
            expect(await paymentLinkService.list(owner.id)).toEqual([]);
            await expect(paymentLinkService.getPublic(link.slug)).rejects.toMatchObject({ response_code: 404 });
            // Already gone; and the payment made through it is still there
            await expect(paymentLinkService.remove(owner.id, link.id)).rejects.toMatchObject({ response_code: 404 });
            const [kept] = await exec().select().from(transactions).where(eq(transactions.reference, payment.reference));
            expect(kept.paymentLink).toBe(link.id);
        });

        it("tops up the user's own wallet: a checkout in their name, priced like a receive, marked as a top-up", async () => {
            const user = await createUser();
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/top", reference: "fcr-top" });
            const transaction: any = await transactionService.createGhsCollectionTransaction({
                amount: 100, fromCurrency: "GHS", toCurrency: "NGN", topUp: true,
                payer: { name: "Ada Obi", email: user.email },
            }, user.id);
            expect(transaction).toMatchObject({ purpose: "top_up", checkoutUrl: "https://checkout.fincra.com/pay/top", amount: 100 });
            expect(fincra.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ amount: 100, customer: { name: "Ada Obi", email: user.email } }));

            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { status: "success", metadata: { reference: transaction.reference } } });
            // Same as a payment link: 100 GHS × ₦100 less 1.5%
            expect(await walletBalance(user.id)).toBe(9_850);
        });

        it("holds a receive over ₦200,000 until an admin allows withdrawal; the earlier balance stays usable", async () => {
            const { default: walletSendService } = await import("../src/services/wallet-send.service");
            const { default: receiveHoldsService } = await import("../src/services/receive-holds.service");
            const { default: walletRepository } = await import("../src/repositories/wallet.repository");
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/big", reference: "fcr-big" });
            const transaction: any = await transactionService.createGhsCollectionTransaction({
                amount: 3_000, fromCurrency: "GHS", toCurrency: "NGN", topUp: true, payer: { name: "Ada Obi", email: user.email },
            }, user.id);
            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 3_000, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { status: "success", metadata: { reference: transaction.reference } } });

            // 3,000 GHS × ₦100 less 1.5% = ₦295,500 credited, all of it held
            expect(await walletBalance(user.id)).toBe(305_500);
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            expect(Number(wallet!.heldBalance)).toBe(295_500);
            // What was there before is still usable; the held part isn't
            await expect(walletSendService.assertCanPay(user.id, "NGN", 10_000)).resolves.toBeTruthy();
            await expect(walletSendService.assertCanPay(user.id, "NGN", 10_001)).rejects.toThrow("naira will be available for withdrawal shortly");
            expect(await walletRepository.debit(wallet!.id, 10_001)).toBeUndefined();
            expect((await receiveHoldsService.list()).map((h) => h.id)).toContain(transaction.id);

            const admin = await createUser();
            await receiveHoldsService.release(transaction.id, admin.id);
            expect(Number((await walletRepository.findByUserAndCurrency(user.id, "NGN"))!.heldBalance)).toBe(0);
            await expect(walletSendService.assertCanPay(user.id, "NGN", 300_000)).resolves.toBeTruthy();
            // Once only
            await expect(receiveHoldsService.release(transaction.id, admin.id)).rejects.toThrow("isn't held");
        });

        it("doesn't hold a receive at or under the limit", async () => {
            const { default: walletRepository } = await import("../src/repositories/wallet.repository");
            const user = await createUser();
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/small", reference: "fcr-small" });
            const transaction: any = await transactionService.createGhsCollectionTransaction({
                amount: 100, fromCurrency: "GHS", toCurrency: "NGN", topUp: true, payer: { name: "Ada Obi", email: user.email },
            }, user.id);
            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { status: "success", metadata: { reference: transaction.reference } } });
            expect(Number((await walletRepository.findByUserAndCurrency(user.id, "NGN"))!.heldBalance)).toBe(0);
        });

        describe("charging the payer's phone directly", () => {
            const payer = { method: "momo", momoNetwork: "MTN Momo", momoNumber: "0241234567", momoName: "Kwame Asante", email: "kwame@tests.solutionpay.co" };
            const link = async () => paymentLinkService.create((await createUser()).id, { currency: "GHS", amount: 100, usage: "reusable" });

            it("prompts the payer's phone instead of sending them to a second form, and credits when Fincra confirms", async () => {
                const l = await link();
                fincra.directCharge.mockResolvedValue({ id: 991, status: "pending", auth_model: null, reference: "x" });
                const payment: any = await paymentLinkService.pay(l.slug, payer);
                expect(payment.checkoutUrl).toBeUndefined();
                expect(payment.approval).toMatchObject({ otpRequired: false });
                expect(payment.approval.message).toContain("Approve the payment on your phone");
                expect(fincra.directCharge).toHaveBeenCalledWith(expect.objectContaining({ currency: "GHS", amount: 100, phone: "+233241234567", operator: "MTN", reference: payment.reference }));
                expect(fincra.createCheckout).not.toHaveBeenCalled();

                fincra.getChargeByReference.mockResolvedValue({ status: "success", amount: 100, fee: 1, currency: "GHS" });
                await fincraWebhookService.handle({ event: "charge.successful", data: { status: "success", reference: payment.reference } });
                expect(fincra.getChargeByReference).toHaveBeenCalledWith(payment.reference);
                const status = await paymentLinkService.paymentStatus(l.slug, payment.reference);
                expect(status.status).toBe("completed");
            });

            it("asks for the code when the network uses one, and passes it on", async () => {
                const l = await link();
                fincra.directCharge.mockResolvedValue({ id: 992, status: "pending", auth_model: "OTP" });
                const payment: any = await paymentLinkService.pay(l.slug, payer);
                expect(payment.approval).toMatchObject({ otpRequired: true });
                fincra.getChargeByReference.mockResolvedValue({ status: "pending" });
                await paymentLinkService.authorizePayment(l.slug, payment.reference, "123456");
                expect(fincra.authorizeCharge).toHaveBeenCalledWith("992", "123456");
                await expect(paymentLinkService.authorizePayment(l.slug, payment.reference, "12")).rejects.toMatchObject({ response_code: 400 });
            });

            it("falls back to the checkout page, phone prefilled, when Fincra won't charge directly", async () => {
                const l = await link();
                fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/fb", reference: "fcr-fb" });
                const payment: any = await paymentLinkService.pay(l.slug, payer);
                expect(payment.checkoutUrl).toBe("https://checkout.fincra.com/pay/fb");
                expect(fincra.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ customer: expect.objectContaining({ phoneNumber: "+233241234567" }) }));
            });
        });

        it("holds a payer-entered amount to the per-payment range, and tells the pay page the range", async () => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            const pricing = await platformSettingsService.getPricing();
            await platformSettingsService.updateSettings({ pricing: { receive: { "GHS-NGN": { ...pricing.receive["GHS-NGN"], limits: { min: 50, max: 1_000 } } } } }, "00000000-0000-4000-8000-000000000001");
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", usage: "reusable" });
            expect((await paymentLinkService.getPublic(link.slug)).limits).toEqual({ min: 50, max: 1_000 });
            const payer = { method: "momo", momoNetwork: "MTN Momo", momoNumber: "0241234567", momoName: "Kwame Asante", email: "kwame@tests.solutionpay.co" };
            await expect(paymentLinkService.pay(link.slug, { ...payer, amount: 2_000 } as any)).rejects.toMatchObject({ message: "The most this link accepts in one payment is GHS 1,000." });
            await expect(paymentLinkService.pay(link.slug, { ...payer, amount: 10 } as any)).rejects.toMatchObject({ message: "The smallest amount per transaction is GHS 50." });
            expect(fincra.createCheckout).not.toHaveBeenCalled();
        });

        it("hands the payer Fincra's checkout and credits the owner once it's paid", async () => {
            const { owner, link, payment } = await pay();
            expect(payment).toMatchObject({ status: "processing", checkoutUrl: "https://checkout.fincra.com/pay/abc", amount: 100, currency: "GHS" });
            expect(fincra.createCheckout).toHaveBeenCalledWith(expect.objectContaining({
                currency: "GHS",
                amount: 100,
                reference: payment.reference,
                // The payer's number prefills Fincra's page
                customer: { name: "Kwame Asante", email: "kwame@tests.solutionpay.co", phoneNumber: "+233241234567" },
                redirectUrl: expect.stringContaining(`/pay/${link.slug}`),
            }));

            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
            const charge = { event: "charge.successful", data: { status: "success", metadata: { reference: payment.reference } } };
            await Promise.all([fincraWebhookService.handle(charge), fincraWebhookService.handle(charge)]);

            // 100 GHS × ₦100 = ₦10,000 less 1.5% = ₦9,850
            expect(await walletBalance(owner.id)).toBe(9_850);
            expect(await accountBalance(fincraCashCode("GHS"))).toBe(10_000);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(150);
            const status = await paymentLinkService.paymentStatus(link.slug, payment.reference);
            expect(status.status).toBe("completed");
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        describe("converting the received GHS to NGN at Fincra", () => {
            const config = () => import("../src/config/env.config").then((m) => m.default as any);
            beforeEach(async () => { (await config()).FINCRA_AUTO_CONVERT_GHS = true; });
            afterAll(async () => { (await config()).FINCRA_AUTO_CONVERT_GHS = false; });

            it("converts what Fincra settled once the payment is confirmed, and books the difference", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                const { default: fxConversionRepository } = await import("../src/repositories/fx-conversion.repository");
                const { owner, payment } = await pay();
                fincra.convert.mockResolvedValue({ reference: "cnv-1", quote: { reference: "q-cnv" } });
                fincra.getConversion.mockResolvedValue({ status: "processing" });
                // Fincra kept GHS 1 of the 100 as its fee
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, amountReceived: 99, currency: "GHS" });
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                expect(await walletBalance(owner.id)).toBe(9_850);
                // Credited, but held until the cedis have been converted
                const held = async () => Number((await walletRepository.findByUserAndCurrency(owner.id, "NGN"))?.heldBalance);
                expect(await held()).toBe(9_850);

                const transaction = await transactionRepository.findByReference(payment.reference);
                await ghsConversionService.processDue(new Date(Date.now() + 60_000));
                expect(await held()).toBe(9_850);
                expect(fincra.convert).toHaveBeenCalledWith(expect.objectContaining({ sourceCurrency: "GHS", destinationCurrency: "NGN", amount: 99 }));
                expect(await fxConversionRepository.findByTransaction(transaction!.id)).toMatchObject({ status: "processing", providerReference: "cnv-1", bookedNgn: 10_000 });

                // Fincra finishes: GHS 99 became ₦9,700. The ₦10,000 booked comes off the GHS cash; ₦300 is an FX loss.
                fincra.getConversion.mockResolvedValue({ status: "successful", amountCharged: 99, amountReceived: 9_700 });
                const webhook = { event: "conversion.successful", data: { reference: "cnv-1" } };
                await Promise.all([fincraWebhookService.handle(webhook), fincraWebhookService.handle(webhook)]);
                expect(await accountBalance(fincraCashCode("GHS"))).toBe(0);
                expect(await accountBalance(fincraCashCode("NGN"))).toBe(9_700);
                expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FX_CONVERSION_NGN)).toBe(-300);
                expect(await fxConversionRepository.findByTransaction(transaction!.id)).toMatchObject({ status: "successful", amountReceived: 9_700 });
                // Converted: the naira can leave the wallet, released once despite two webhooks
                expect(await held()).toBe(0);
                expect(fincra.convert).toHaveBeenCalledTimes(1);
                expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
            });

            it("waits for the cedis to land at Fincra and converts straight away, without waiting for the sweeper", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                const { default: fxConversionRepository } = await import("../src/repositories/fx-conversion.repository");
                const { payment } = await pay();
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
                // Not settled for the first two looks, then it is
                fincra.getBalances
                    .mockResolvedValueOnce([{ currency: "GHS", available: 0 }])
                    .mockResolvedValueOnce([{ currency: "GHS", available: 0 }])
                    .mockResolvedValue([{ currency: "GHS", available: 500 }]);
                fincra.convert.mockResolvedValue({ reference: "cnv-fast", quote: { reference: "q-fast" } });
                fincra.getConversion.mockResolvedValue({ status: "processing" });
                // The real kick, looking every 10ms instead of every 20 seconds
                const realKick = ghsConversionService.kick.bind(ghsConversionService);
                const kick = vi.spyOn(ghsConversionService, "kick").mockImplementationOnce((id: string) => realKick(id, { everyMs: 10, forMs: 2_000 }));
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                const transaction = await transactionRepository.findByReference(payment.reference);
                await vi.waitFor(async () => {
                    expect(await fxConversionRepository.findByTransaction(transaction!.id)).toMatchObject({ status: "processing", providerReference: "cnv-fast", attempts: 1 });
                }, { timeout: 3_000, interval: 20 });
                kick.mockRestore();
            });

            it("retries later when Fincra can't convert yet (e.g. the GHS isn't settled)", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                const { default: fxConversionRepository } = await import("../src/repositories/fx-conversion.repository");
                const { FincraError } = await import("../src/services/fincra.service");
                const { payment } = await pay();
                fincra.convert.mockRejectedValue(new FincraError("Insufficient balance", 422));
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                const transaction = await transactionRepository.findByReference(payment.reference);
                const now = Date.now() + 60_000;
                await ghsConversionService.processDue(new Date(now));
                const waiting = await fxConversionRepository.findByTransaction(transaction!.id);
                expect(waiting).toMatchObject({ status: "pending", lastError: "Insufficient balance" });
                expect(new Date(waiting!.nextAttemptAt).getTime()).toBeGreaterThan(now);

                // Next time it works, with a new reference
                fincra.convert.mockResolvedValue({ reference: "cnv-2", quote: { reference: "q-2" } });
                fincra.getConversion.mockResolvedValue({ status: "successful", amountCharged: 100, amountReceived: 10_050 });
                await ghsConversionService.processDue(new Date(now + 3 * 60 * 60_000));
                const done = await fxConversionRepository.findByTransaction(transaction!.id);
                expect(done).toMatchObject({ status: "successful", amountReceived: 10_050 });
                const references = fincra.convert.mock.calls.map((c: any[]) => c[0].customerReference);
                expect(new Set(references).size).toBe(references.length);
                expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FX_CONVERSION_NGN)).toBe(50);
                expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
            });
        });

        describe("making sure every credited GHS receipt gets converted", () => {
            const config = () => import("../src/config/env.config").then((m) => m.default as any);
            afterAll(async () => { (await config()).FINCRA_AUTO_CONVERT_GHS = false; });

            it("queues a credited receipt that missed its conversion, on the next sweep", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                const { default: fxConversionRepository } = await import("../src/repositories/fx-conversion.repository");
                (await config()).FINCRA_AUTO_CONVERT_GHS = false; // credited without queuing, as if the step was missed
                const { payment } = await pay();
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, amountReceived: 99, currency: "GHS" });
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                const transaction = await transactionRepository.findByReference(payment.reference);
                expect(await fxConversionRepository.findByTransaction(transaction!.id)).toBeUndefined();

                (await config()).FINCRA_AUTO_CONVERT_GHS = true;
                fincra.convert.mockResolvedValue({ reference: "cnv-missed", quote: { reference: "q-m" } });
                fincra.getConversion.mockResolvedValue({ status: "processing" });
                await ghsConversionService.processDue(new Date(Date.now() + 10 * 60_000));
                expect(await fxConversionRepository.findByTransaction(transaction!.id)).toMatchObject({ status: "processing", sourceAmount: 99, bookedNgn: 10_000 });
            });

            it("converts on demand, giving a failed conversion fresh retries", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                const { default: fxConversionRepository } = await import("../src/repositories/fx-conversion.repository");
                (await config()).FINCRA_AUTO_CONVERT_GHS = true;
                const { payment } = await pay();
                fincra.convert.mockRejectedValue(new Error("down"));
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                const transaction = await transactionRepository.findByReference(payment.reference);
                const row = await fxConversionRepository.findByTransaction(transaction!.id);
                await fxConversionRepository.update(row!.id, { status: "failed", attempts: 11, lastError: "gave up" });

                fincra.convert.mockResolvedValue({ reference: "cnv-now", quote: { reference: "q-now" } });
                fincra.getConversion.mockResolvedValue({ status: "processing" });
                const converted = await ghsConversionService.convertNow(transaction!.id);
                expect(converted).toMatchObject({ status: "processing", providerReference: "cnv-now", attempts: 1 });
            });

            it("converts Fincra's balance when it's a little short of the settled amount", async () => {
                const { default: ghsConversionService } = await import("../src/services/ghs-conversion.service");
                (await config()).FINCRA_AUTO_CONVERT_GHS = true;
                const { payment } = await pay();
                fincra.getBalances.mockResolvedValueOnce([{ currency: "GHS", available: 98.5, ledger: 98.5 }]);
                fincra.convert.mockResolvedValue({ reference: "cnv-short", quote: { reference: "q-s" } });
                fincra.getConversion.mockResolvedValue({ status: "processing" });
                fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
                fincra.convert.mockClear();
                await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
                await ghsConversionService.processDue(new Date(Date.now() + 60_000));
                expect(fincra.convert).toHaveBeenCalledWith(expect.objectContaining({ amount: 98.5 }));
            });
        });

        it("credits once however many charge webhooks and status checks race", async () => {
            const { owner, payment } = await pay();
            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
            const charge = { event: "charge.successful", data: { metadata: { reference: payment.reference } } };
            await Promise.all([
                ...[1, 2, 3, 4].map(() => fincraWebhookService.handle(charge)),
                transactionRepository.findByReference(payment.reference).then((t) => transactionService.pollGhsStatus(t!.id)),
            ]);
            await fincraWebhookService.handle(charge);
            expect(await walletBalance(owner.id)).toBe(9_850);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("credits nothing unless Fincra confirms the full amount", async () => {
            const { owner, payment } = await pay();
            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 40, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
            expect(await walletBalance(owner.id)).toBe(0);

            fincra.getCheckout.mockResolvedValue({ status: "pending", amount: 100, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
            expect(await walletBalance(owner.id)).toBe(0);
        });

        it("asks for the details the owner wants, and sends the payer back to their site after paying", async () => {
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, {
                currency: "GHS", amount: 100, usage: "reusable",
                redirectUrl: "https://shop.tests.solutionpay.co/thanks?order=42", collect: ["name", "email", "phone", "email"],
            });
            // Email isn't a separate ask: the payment page always has an email field
            expect(link).toMatchObject({ redirectUrl: "https://shop.tests.solutionpay.co/thanks?order=42", collect: ["name", "phone"] });
            expect(await paymentLinkService.getPublic(link.slug)).toMatchObject({ collect: ["name", "phone"], redirects: true });

            const momo = { method: "momo", momoNetwork: "MTN Momo", momoNumber: "0241234567", momoName: "Kwame Asante" };
            await expect(paymentLinkService.pay(link.slug, { ...momo, email: "kwame@tests.solutionpay.co" }))
                .rejects.toMatchObject({ response_code: 400, details: { issues: expect.arrayContaining([expect.objectContaining({ path: "payerName" }), expect.objectContaining({ path: "payerPhone" })]) } });

            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/abc", reference: "fcr-p-9" });
            const payment: any = await paymentLinkService.pay(link.slug, { ...momo, email: "kwame@tests.solutionpay.co", payerName: "Kwame A. Asante", payerPhone: "+233 24 123 4567" });
            const stored = await transactionRepository.findByReference(payment.reference);
            expect(stored?.payer).toMatchObject({ name: "Kwame A. Asante", email: "kwame@tests.solutionpay.co", phone: "+233 24 123 4567" });

            // Not until it's paid
            fincra.getCheckout.mockResolvedValue({ status: "pending", amount: 100, currency: "GHS" });
            expect((await paymentLinkService.paymentStatus(link.slug, payment.reference)) as any).not.toHaveProperty("redirectUrl");
            fincra.getCheckout.mockResolvedValue({ status: "success", amount: 100, currency: "GHS" });
            await fincraWebhookService.handle({ event: "charge.successful", data: { metadata: { reference: payment.reference } } });
            const done: any = await paymentLinkService.paymentStatus(link.slug, payment.reference);
            expect(done.status).toBe("completed");
            const back = new URL(done.redirectUrl);
            expect(back.origin + back.pathname).toBe("https://shop.tests.solutionpay.co/thanks");
            expect(Object.fromEntries(back.searchParams)).toEqual({ order: "42", reference: payment.reference, status: "completed" });
        });

        it("makes every link reusable, even one asked for as single-use", async () => {
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", amount: 100, usage: "single" });
            expect(link).toMatchObject({ usage: "reusable", status: "active" });
        });

        it("lets the owner edit a link: amount, title, what it asks for and the thank-you page", async () => {
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", amount: 100, title: "Rice" });
            const edited = await paymentLinkService.update(owner.id, link.id, {
                amount: 250, title: "Beans", collect: ["phone", "email"], redirectUrl: "https://shop.tests.solutionpay.co/done",
            });
            expect(edited).toMatchObject({ slug: link.slug, currency: "GHS", amount: 250, title: "Beans", collect: ["phone"], redirectUrl: "https://shop.tests.solutionpay.co/done", active: true });
            expect(await paymentLinkService.getPublic(link.slug)).toMatchObject({ amount: 250, title: "Beans", collect: ["phone"], redirects: true });

            // Clearing: any amount, no title, no thank-you page
            const cleared = await paymentLinkService.update(owner.id, link.id, { amount: null, title: "", redirectUrl: null });
            expect(cleared).toMatchObject({ amount: null, title: null, redirectUrl: null });

            // Same amount rules as creating; someone else's link isn't found
            await expect(paymentLinkService.update(owner.id, link.id, { amount: 10.5 })).rejects.toMatchObject({ response_code: 400 });
            await expect(paymentLinkService.update(owner.id, link.id, { redirectUrl: "javascript:alert(1)" })).rejects.toMatchObject({ response_code: 400 });
            await expect(paymentLinkService.update(owner.id, link.id, {})).rejects.toMatchObject({ response_code: 400 });
            const stranger = await createUser();
            await expect(paymentLinkService.update(stranger.id, link.id, { title: "Mine" })).rejects.toMatchObject({ response_code: 404 });
        });

        it("stops a link whose country an admin greyed out for receiving, and refuses new ones there", async () => {
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", amount: 100 });
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ operations: { currencies: { greyed: ["RECEIVE:GHS"] } } }, "00000000-0000-4000-8000-000000000001");
            try {
                expect(await paymentLinkService.getPublic(link.slug)).toMatchObject({ available: false });
                await expect(paymentLinkService.create(owner.id, { currency: "GHS" })).rejects.toMatchObject({ response_code: 403 });
            } finally {
                await platformSettingsService.updateSettings({ operations: { currencies: { greyed: [] } } }, "00000000-0000-4000-8000-000000000001");
            }
            expect(await paymentLinkService.getPublic(link.slug)).toMatchObject({ available: true });
        });

        it("only redirects to a real web address", async () => {
            const owner = await createUser();
            for (const redirectUrl of ["javascript:alert(1)", "shop.tests.solutionpay.co", "http://shop.tests.solutionpay.co", "ftp://x.test"]) {
                await expect(paymentLinkService.create(owner.id, { currency: "GHS", usage: "reusable", redirectUrl })).rejects.toMatchObject({ response_code: 400 });
            }
            await expect(paymentLinkService.create(owner.id, { currency: "GHS", usage: "reusable", collect: ["passport"] })).rejects.toMatchObject({ response_code: 400 });
        });

        it("takes whole cedis only", async () => {
            const owner = await createUser();
            await expect(paymentLinkService.create(owner.id, { currency: "GHS", amount: 10.5, usage: "reusable" })).rejects.toMatchObject({ response_code: 400 });
        });
    });

    describe("Fincra helpers", () => {
        it("reads NGN per GHS from a quote either way round", () => {
            expect(toNgnPerGhs({ sourceCurrency: "NGN", sourceAmount: 105_000, destinationAmount: 1000 })).toBe(105);
            expect(toNgnPerGhs({ sourceCurrency: "GHS", sourceAmount: 1000, destinationAmount: 105_000 })).toBe(105);
            expect(toNgnPerGhs({ rate: 0.01 })).toBe(100);
            expect(toNgnPerGhs({ rate: 98 })).toBe(98);
        });

        it("accepts only webhooks signed with the webhook key", async () => {
            const { default: real } = await vi.importActual<typeof import("../src/services/fincra.service")>("../src/services/fincra.service");
            const config = (await import("../src/config/env.config")).default;
            const previous = config.FINCRA_WEBHOOK_SECRET;
            config.FINCRA_WEBHOOK_SECRET = "whsec-test";
            try {
                const body = { event: "collection.successful", data: { reference: "r1" } };
                const raw = JSON.stringify(body);
                const good = crypto.createHmac("sha512", "whsec-test").update(raw).digest("hex");
                expect(real.verifyWebhookSignature(raw, body, good)).toBe(true);
                expect(real.verifyWebhookSignature(raw, body, good.replace(/^./, (c) => (c === "a" ? "b" : "a")))).toBe(false);
                expect(real.verifyWebhookSignature(raw, body, undefined)).toBe(false);
                config.FINCRA_WEBHOOK_SECRET = "";
                expect(real.verifyWebhookSignature(raw, body, good)).toBe(false);
            } finally {
                config.FINCRA_WEBHOOK_SECRET = previous;
            }
        });
    });

    describe("rates shown to users", () => {
        const ADMIN = "00000000-0000-4000-8000-000000000001";
        const listForUsers = async () => {
            const { default: ExchangeRateService } = await import("../src/services/exchange-rate.service");
            return new ExchangeRateService().listForUsers();
        };
        const addAdminRate = async (from: string, to: string, rate: number, isActive = true) => {
            const { default: ExchangeRateService } = await import("../src/services/exchange-rate.service");
            return new ExchangeRateService().create({ from: from as any, to: to as any, rate, isActive });
        };
        /** A manual row from before live pricing (the service no longer allows them for GHS) */
        const addLegacyRow = async (from: string, to: string, rate: number) => {
            const { exchangeRates } = await import("../src/db/schema");
            await exec().insert(exchangeRates).values({ from: from as any, to: to as any, rate, isActive: true });
        };

        it("serves NGN↔GHS from Fincra with each direction's buffer, not the admin's manual rate", async () => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ pricing: {
                send: { "NGN-GHS": { rate: { percent: 2, fixed: 1 }, providerFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 } } },
                receive: { "GHS-NGN": { rate: { percent: 3, fixed: 0 }, providerFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 } } },
            } }, ADMIN);
            await addLegacyRow("NGN", "GHS", 121);
            await addLegacyRow("GHS", "NGN", 113);
            // RMB has no provider: it uses the admin's manual RMB rate (₦200 per yuan)
            await platformSettingsService.updateSettings({ operations: { manual: { rates: { RMB: 200 } } } }, ADMIN);
            // Manual rates can't be added for a live currency any more
            await expect(addAdminRate("NGN", "KES", 0.09)).rejects.toMatchObject({ response_code: 400 });

            const rates = await listForUsers();
            const pair = (from: string, to: string) => rates.find((r) => r.from === from && r.to === to);
            // Fincra says ₦100 per GHS: sends pay ₦100 + 2% + ₦1 per cedi, receives get ₦100 − 3%.
            // Rates are units of `to` per 1 `from`, so NGN→GHS is cedis per naira
            expect(pair("NGN", "GHS")?.source).toBe("live");
            expect(pair("NGN", "GHS")?.rate).toBeCloseTo(1 / 103, 8);
            expect(pair("GHS", "NGN")).toMatchObject({ rate: 97, source: "live" });
            // Fincra doesn't price RMB: the manual RMB rate, as yuan per naira
            expect(pair("NGN", "RMB")).toMatchObject({ rate: 0.005, source: "admin" });
        });

        it("shows live GHS rates with no admin row, and still shows a currency the admin turned off", async () => {
            let rates = await listForUsers();
            expect(rates.find((r) => r.from === "NGN" && r.to === "GHS")?.source).toBe("live");
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ operations: { currencies: { off: ["GHS"] } } }, "00000000-0000-4000-8000-000000000001");
            rates = await listForUsers();
            // Turned off for sending and receiving, but its rate still shows in the calculator
            expect(rates.find((r) => r.from === "NGN" && r.to === "GHS")?.source).toBe("live");
            await platformSettingsService.updateSettings({ operations: { currencies: { off: [] } } }, "00000000-0000-4000-8000-000000000001");
        });

        it("leaves a pair out when Fincra can't be reached, rather than showing an old manual rate", async () => {
            fincra.ngnPerGhs.mockRejectedValueOnce(new Error("Fincra is down")).mockRejectedValueOnce(new Error("Fincra is down"));
            await addLegacyRow("NGN", "GHS", 121);
            const rates = await listForUsers();
            expect(rates.find((r) => r.from === "NGN" && r.to === "GHS")).toBeUndefined();
            expect(rates.find((r) => r.from === "GHS" && r.to === "NGN")).toBeUndefined();
        });
    });

    describe("pausing and freezing", () => {
        const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
        const setPause = async (pause: Record<string, unknown>) => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ operations: { pause } }, ADMIN_ID);
        };
        /** Runs the money guard for a request and returns the error it passes on, if any */
        const guard = async (method: string, path: string, user: Record<string, unknown>) => {
            const { moneyGuard } = await import("../src/middlewares/operations.middleware");
            let passed: any = "not called";
            await moneyGuard({ method, path } as any, { locals: { user } } as any, (err?: unknown) => { passed = err; });
            return passed;
        };

        it("knows which routes move money, and which way", async () => {
            const { moneyRouteKind } = await import("../src/middlewares/operations.middleware");
            expect(moneyRouteKind("POST", "/ogateway/manual")).toBe("out");
            expect(moneyRouteKind("POST", "/wallet/withdraw")).toBe("out");
            expect(moneyRouteKind("POST", "/ghs/top-up")).toBe("in");
            expect(moneyRouteKind("POST", "/payment-links")).toBe("in");
            expect(moneyRouteKind("GET", "/ogateway/manual")).toBeNull();
            expect(moneyRouteKind("POST", "/wallet/exchange/quote")).toBeNull();
        });

        it("stops money moving while payments are paused, except for admins", async () => {
            const { ROLE_MAP } = await import("../src/common/constant");
            await setPause({ payments: true, message: "Back at 3pm." });
            const blocked = await guard("POST", "/ogateway", { role: ROLE_MAP.USER, freeze: "none" });
            expect(blocked).toMatchObject({ response_code: 503, details: { code: "PAYMENTS_PAUSED" } });
            expect(blocked.message).toContain("Back at 3pm.");
            expect(blocked.message).toContain("support@solutionpay.co");
            expect(await guard("POST", "/ogateway", { role: ROLE_MAP.ADMIN })).toBeUndefined();
            expect(await guard("GET", "/wallet", { role: ROLE_MAP.USER })).toBeUndefined();
            await setPause({ payments: false });
            expect(await guard("POST", "/ogateway", { role: ROLE_MAP.USER, freeze: "none" })).toBeUndefined();
        });

        it("applies a user's freeze: balance stops money leaving, account stops everything", async () => {
            const { ROLE_MAP } = await import("../src/common/constant");
            const balance = { role: ROLE_MAP.USER, freeze: "balance" };
            expect(await guard("POST", "/wallet/withdraw", balance)).toMatchObject({ response_code: 403, details: { code: "BALANCE_FROZEN" } });
            expect(await guard("POST", "/ghs/top-up", balance)).toBeUndefined();
            const account = { role: ROLE_MAP.USER, freeze: "account" };
            expect(await guard("POST", "/ghs/top-up", account)).toMatchObject({ response_code: 403, details: { code: "ACCOUNT_FROZEN" } });
            expect(await guard("POST", "/ogateway/manual", account)).toMatchObject({ details: { code: "ACCOUNT_FROZEN" } });
        });

        it("refuses sign-in for suspended accounts, and for everyone but admins while sign-ins are paused", async () => {
            const { signInBlock } = await import("../src/middlewares/operations.middleware");
            const { ROLE_MAP } = await import("../src/common/constant");
            expect(await signInBlock({ status: "suspended", role: ROLE_MAP.USER })).toMatchObject({ response_code: 401, details: { code: "ACCOUNT_SUSPENDED" } });
            expect(await signInBlock({ status: "active", role: ROLE_MAP.USER })).toBeNull();
            await setPause({ logins: true });
            expect(await signInBlock({ status: "active", role: ROLE_MAP.USER })).toMatchObject({ response_code: 503, details: { code: "LOGINS_PAUSED" } });
            expect(await signInBlock({ status: "active", role: ROLE_MAP.ADMIN })).toBeNull();
        });

        it("takes no payment-link payments while paused, or for a frozen account", async () => {
            const { default: userRepository } = await import("../src/repositories/user.repository");
            const owner = await createUser();
            const link = await paymentLinkService.create(owner.id, { currency: "GHS", amount: 100, usage: "reusable" });
            const payer = { method: "momo", momoNetwork: "MTN Momo", momoNumber: "0241234567", momoName: "Kwame Asante", email: "kwame@tests.solutionpay.co" };

            await setPause({ payments: true });
            expect((await paymentLinkService.getPublic(link.slug))).toMatchObject({ available: false, unavailableReason: "paused" });
            await expect(paymentLinkService.pay(link.slug, payer)).rejects.toMatchObject({ response_code: 503 });
            await setPause({ payments: false });

            await userRepository.update(owner.id, { freeze: "account" } as any);
            expect((await paymentLinkService.getPublic(link.slug)).available).toBe(false);
            await expect(paymentLinkService.pay(link.slug, payer)).rejects.toMatchObject({ response_code: 409 });
            expect(fincra.createCheckout).not.toHaveBeenCalled();
        });
    });

    describe("large sends held for an admin", () => {
        const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
        const limitTo = async (thresholdNgn: number) => {
            const { default: platformSettingsService } = await import("../src/services/platform-settings.service");
            await platformSettingsService.updateSettings({ operations: { approvals: { thresholdNgn } } }, ADMIN_ID);
        };

        it("holds a send over the limit (money taken, Fincra not asked), then sends it with a fresh quote when approved", async () => {
            const { default: approvalService } = await import("../src/services/approval.service");
            await limitTo(5_000);
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            const held: any = await send(user.id);
            expect(held.status).toBe("awaiting_approval");
            expect(await walletBalance(user.id)).toBe(39_850);
            expect(fincra.createPayout).not.toHaveBeenCalled();

            const [hold] = await approvalService.list("pending");
            expect(hold).toMatchObject({ kind: "ghs_send", reference: held.reference, currency: "GHS", amountNgn: 10_150, user: { id: user.id } });

            fincra.quote.mockResolvedValueOnce({ reference: "q-fresh", sourceAmount: 9_950, destinationAmount: 100, amountToCharge: 10_000 });
            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_H", status: "processing" });
            expect(await approvalService.approve(hold.id, ADMIN_ID)).toMatchObject({ outcome: "approved" });
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({ customerReference: held.reference, quoteReference: "q-fresh", amount: 9_950 }));
            expect((await transactionRepository.findById(held.id))?.status).toBe("processing");
            // Decided once only
            await expect(approvalService.approve(hold.id, ADMIN_ID)).rejects.toMatchObject({ response_code: 409 });
        });

        it("refunds instead of sending when the rate has moved past what the user paid", async () => {
            const { default: approvalService } = await import("../src/services/approval.service");
            await limitTo(5_000);
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            const held: any = await send(user.id);
            const [hold] = await approvalService.list("pending");
            fincra.quote.mockResolvedValueOnce({ reference: "q-dear", sourceAmount: 10_500, destinationAmount: 100, amountToCharge: 10_600 });
            expect(await approvalService.approve(hold.id, ADMIN_ID)).toMatchObject({ outcome: "failed" });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(50_000);
            expect((await transactionRepository.findById(held.id))?.status).toBe("failed");
        });

        it("refunds a rejected send with the reason, and leaves exempt users and smaller sends alone", async () => {
            const { default: approvalService } = await import("../src/services/approval.service");
            const { default: userRepository } = await import("../src/repositories/user.repository");
            await limitTo(5_000);
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            const held: any = await send(user.id);
            const [hold] = await approvalService.list("pending");
            await expect(approvalService.reject(hold.id, ADMIN_ID, "")).rejects.toMatchObject({ response_code: 400 });
            expect(await approvalService.reject(hold.id, ADMIN_ID, "Recipient looks wrong")).toMatchObject({ outcome: "rejected" });
            expect(await walletBalance(user.id)).toBe(50_000);
            expect(await transactionRepository.findById(held.id)).toMatchObject({ status: "failed", cancelReason: "Recipient looks wrong" });

            fincra.createPayout.mockResolvedValue({ reference: "FP_GH_X", status: "processing" });
            await userRepository.update(user.id, { approvalExempt: true });
            expect(((await send(user.id)) as any).status).toBe("processing");
            await userRepository.update(user.id, { approvalExempt: false, approvalThresholdNgn: 100_000 });
            expect(((await send(user.id)) as any).status).toBe("processing");
        });
    });
});
