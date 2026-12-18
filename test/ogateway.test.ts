import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { notifyAdmins } = vi.hoisted(() => {
    process.env.OGATEWAY_API_KEY = "live_test_key";
    process.env.OGATEWAY_WEBHOOK_SECRET = "whsec_test";
    return { notifyAdmins: vi.fn() };
});

// OGateway is mocked (its helpers and network names are real): 1 KES = ₦12
vi.mock("../src/services/ogateway.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/ogateway.service")>();
    const real = actual.default;
    return {
        ...actual,
        default: {
            ngnPerUnit: vi.fn(async () => 12),
            networkCode: real.networkCode.bind(real),
            verifyWebhookSignature: real.verifyWebhookSignature.bind(real),
            payoutMobileMoney: vi.fn(),
            collectMobileMoney: vi.fn(),
            getPayment: vi.fn(),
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
        notifyAdmins = notifyAdmins;
        sendNotification = vi.fn();
        emailService = { sendNotificationEmail: vi.fn() };
    },
}));

import crypto from "crypto";
import { eq } from "drizzle-orm";
import { notifications, transactions as transactionsTable } from "../src/db/schema";
import { exec } from "../src/repositories/utils";
import approvalService from "../src/services/approval.service";
import ogatewayService, { OGatewayError } from "../src/services/ogateway.service";
import TransactionService from "../src/services/transaction.service";
import transactionRepository from "../src/repositories/transaction.repository";
import platformSettingsService from "../src/services/platform-settings.service";
import providerRoutesService from "../src/services/provider-routes.service";
import providerHealthService from "../src/services/provider-health.service";
import reconciliationService from "../src/services/reconciliation.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import { ROLE_MAP, ogCashAccountCode, ogPaymentInflightCode } from "../src/common/constant";

const og = ogatewayService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const transactionService = new TransactionService();
const ONE_PERCENT = { providerFee: { percent: 1, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, rate: { percent: 0, fixed: 0 }, feeCurrency: "NGN", limits: { min: 0, max: 0 } };
const LOW_BALANCE = new OGatewayError("Sorry, You do not have enough in your KES wallet. Your balance is KES0.00", 400);

const route = async (routes: Record<string, unknown>, thresholdNgn = 500_000) => {
    const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
    await platformSettingsService.updateSettings({ operations: { routes, approvals: { thresholdNgn } }, pricing: { send: { "NGN-KES@o": ONE_PERCENT, "NGN-GHS@o": ONE_PERCENT }, receive: { "KES-NGN@o": ONE_PERCENT } } }, admin.id);
    return admin.id;
};
const kesPayment = (amount = 1_000) => ({
    reason: "bills", amount, pin: TEST_PIN, toCurrency: "KES",
    destination: { accountType: "momo", accountName: "Wanjiku Kamau", accountNumber: "0712345678", network: "M-Pesa", country: "KE" },
});
const send = (userId: string, amount?: number) => transactionService.createOGatewayPayoutTransaction("KES", kesPayment(amount), userId);

describe("OGateway (GHS and KES mobile money)", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        providerHealthService.clear("ogateway", "send", "KES");
        providerHealthService.clear("ogateway", "send", "GHS");
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("refuses while KES still goes through YellowCard (the default)", async () => {
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        await expect(send(user.id)).rejects.toMatchObject({ details: { code: "ROUTE_CHANGED" } });
        expect(og.payoutMobileMoney).not.toHaveBeenCalled();
    });

    it("pays KES to M-Pesa from our KES wallet there, and settles on its webhook", async () => {
        await route({ "send:KES": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockResolvedValue({ id: "og-1", status: "INITIATED" });

        const transaction: any = await send(user.id);
        expect(transaction.status).toBe("processing");
        // 1,000 KES × ₦12 = ₦12,000, plus 1% = ₦120
        expect(await walletBalance(user.id)).toBe(50_000 - 12_120);
        expect(og.payoutMobileMoney).toHaveBeenCalledWith(expect.objectContaining({
            reference: transaction.reference, amount: 1_000, currency: "KES", network: "MPS_KE", accountNumber: "254712345678",
        }));
        expect(await accountBalance(ogPaymentInflightCode("KES"))).toBe(-12_000);

        await transactionService.handleOGatewayPayment({ reference_business: transaction.reference, id: "og-1", status: "COMPLETED" });
        await transactionService.handleOGatewayPayment({ reference_business: transaction.reference, id: "og-1", status: "COMPLETED" });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
        expect(await accountBalance(ogPaymentInflightCode("KES"))).toBe(0);
        // Drawn from our wallet there at OGateway's rate
        expect(await accountBalance(ogCashAccountCode("KES"))).toBe(-12_000);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("refunds the whole charge when OGateway fails the payout", async () => {
        await route({ "send:KES": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockResolvedValue({ id: "og-2", status: "INITIATED" });
        const transaction: any = await send(user.id);

        await transactionService.handleOGatewayPayment({ reference_business: transaction.reference, status: "FAILED" });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("failed");
        expect(await walletBalance(user.id)).toBe(50_000);
        expect(await accountBalance(ogPaymentInflightCode("KES"))).toBe(0);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("keeps a 100 KES payout pending without notifying the customer, and retries after a top-up", async () => {
        await route({ "send:KES": { main: "o", backup: "y" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(LOW_BALANCE);

        const body = { ...kesPayment(100), idempotencyKey: "100-kes" };
        await expect(transactionService.sendThroughRoute("yellowcard", body, user.id)).rejects.toMatchObject({ details: { code: "ROUTE_CHANGED", provider: "o" } });
        expect(await walletBalance(user.id)).toBe(50_000);
        const transaction = await transactionService.sendThroughRoute("ogateway", body, user.id);
        expect(transaction.status).toBe("waiting_for_funds");
        expect(await walletBalance(user.id)).toBe(50_000 - 1_212);
        expect((await providerRoutesService.table())["send:KES"]).toBe("y");
        expect(await transactionService.sendThroughRoute("yellowcard", body, user.id)).toMatchObject({ id: transaction.id });
        expect(notifyAdmins).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            title: expect.stringContaining("Waiting for funds at OGateway"),
            message: expect.stringContaining("OGateway's balance is too low"),
            type: "liquidity.waiting",
        }), expect.anything());
        expect(await approvalService.list("pending")).toMatchObject([{ waitingForFunds: { provider: "o" } }]);
        expect(await exec().select().from(notifications).where(eq(notifications.user, user.id))).toEqual([]);
        const history = await transactionRepository.paginateHistory({ user: user.id, status: "in_progress" }, { page: 1, limit: 10 });
        expect(history.data).toMatchObject([{ id: transaction.id, status: "waiting_for_funds" }]);
        expect(await transactionService.pollOGatewayStatus(transaction.id)).toMatchObject({ providerStatus: "waiting_for_funds" });
        expect(og.getPayment).not.toHaveBeenCalled();
        await transactionService.handleOGatewayPayment({ reference_business: transaction.reference, status: "FAILED" });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("waiting_for_funds");

        og.payoutMobileMoney.mockResolvedValue({ id: "og-after-top-up", status: "INITIATED" });
        expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 1, waiting: 0 });
        const calls = og.payoutMobileMoney.mock.calls;
        const attempt = calls[calls.length - 1]?.[0]?.reference;
        expect(attempt).not.toBe(transaction.reference);
        expect(og.payoutMobileMoney).toHaveBeenCalledTimes(2);
        await transactionService.handleOGatewayPayment({ reference_business: attempt, status: "COMPLETED" });
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
        expect(await walletBalance(user.id)).toBe(50_000 - 1_212);
        expect(await exec().select().from(notifications).where(eq(notifications.user, user.id))).toEqual([]);
        expect(notifyAdmins).toHaveBeenCalledTimes(1);
    });

    it("keeps the same hold when a genuine approval encounters a provider shortage", async () => {
        const admin = await route({ "send:KES": { main: "o" } }, 1_000);
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(LOW_BALANCE);
        const payment = await send(user.id, 100);
        expect(payment.status).toBe("awaiting_approval");
        expect(og.payoutMobileMoney).not.toHaveBeenCalled();
        const [original] = await approvalService.list("pending");
        expect(original.waitingForFunds).toBeNull();
        expect(await approvalService.approve(original.id, admin)).toMatchObject({ outcome: "waiting" });
        expect(await approvalService.list("pending")).toMatchObject([{ id: original.id, waitingForFunds: { provider: "o" } }]);
        expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 0, waiting: 1 });
        expect(notifyAdmins).toHaveBeenCalledTimes(2);
        const notices = await exec().select().from(notifications).where(eq(notifications.user, user.id));
        expect(notices.map((notice) => notice.type)).toEqual(["approval.waiting"]);
    });

    it("retries GHS even when the older KES hold is still short", async () => {
        await route({ "send:KES": { main: "o" }, "send:GHS": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(LOW_BALANCE);
        const kes = await send(user.id, 100);
        const ghs = await transactionService.createOGatewayPayoutTransaction("GHS", {
            ...kesPayment(100), destination: { accountName: "Ama Mensah", accountNumber: "0241234567", network: "MTN" },
        }, user.id);
        // Older holds can still be retried while an instance is rolling over.
        await transactionRepository.update(kes.id, { status: "awaiting_approval" });
        og.payoutMobileMoney.mockImplementation(async ({ currency }) => {
            if (currency === "KES") throw LOW_BALANCE;
            return { id: "ghs-after-top-up", status: "INITIATED" };
        });
        expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 1, waiting: 1 });
        expect((await transactionRepository.findById(kes.id))?.status).toBe("waiting_for_funds");
        expect((await transactionRepository.findById(ghs.id))?.status).toBe("processing");
    });

    it("allows a retry or a refund to claim a hold only once", async () => {
        const admin = await route({ "send:KES": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(LOW_BALANCE);
        const payment = await send(user.id, 100);
        const [hold] = await approvalService.list("pending");
        let finishPayout!: (payment: { id: string; status: string }) => void;
        const provider = new Promise<{ id: string; status: string }>((resolve) => { finishPayout = resolve; });
        og.payoutMobileMoney.mockReturnValue(provider);
        const retry = approvalService.approve(hold.id, admin);
        try {
            await vi.waitFor(() => expect(og.payoutMobileMoney).toHaveBeenCalledTimes(2));
            await expect(approvalService.reject(hold.id, admin, "Cancel this payout")).rejects.toMatchObject({ response_code: 409 });
        } finally {
            finishPayout({ id: "accepted-retry", status: "INITIATED" });
            await expect(retry).resolves.toMatchObject({ outcome: "approved" });
        }
        expect((await transactionRepository.findById(payment.id))?.status).toBe("processing");
        expect(await walletBalance(user.id)).toBe(50_000 - 1_212);
    });

    it("offers KES sends through OGateway even when YellowCard has KES sending closed", async () => {
        await route({ "send:KES": { main: "o" } });
        const markets = await providerRoutesService.availableMarkets({ send: [], receive: [{ currency: "KES", country: "KE" }] });
        expect(markets.available.send).toContainEqual({ currency: "KES", country: "KE" });
        expect(markets.viaYellowCard.send).toEqual([]);
        expect(markets.viaYellowCard.receive).toEqual([{ currency: "KES", country: "KE" }]);
    });

    it("releases a pending payout's wallet debit once when an admin rejects it", async () => {
        const admin = await route({ "send:KES": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(LOW_BALANCE);
        const payment = await send(user.id, 100);
        const [hold] = await approvalService.list("pending");
        await expect(approvalService.reject(hold.id, admin, "Cancel this payout")).resolves.toMatchObject({ outcome: "rejected" });
        await expect(approvalService.approve(hold.id, admin)).rejects.toMatchObject({ response_code: 409 });
        expect((await transactionRepository.findById(payment.id))?.status).toBe("failed");
        expect(await walletBalance(user.id)).toBe(50_000);
        expect(og.payoutMobileMoney).toHaveBeenCalledTimes(1);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("leaves an ambiguous provider response for status checks instead of scheduling a second payout", async () => {
        await route({ "send:KES": { main: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(new OGatewayError("Insufficient balance", 503));
        const payment = await send(user.id, 100);
        expect(payment).toMatchObject({ status: "processing", details: { providerStatus: "unknown" } });
        expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 0, waiting: 0 });
        expect(og.payoutMobileMoney).toHaveBeenCalledTimes(1);
    });

    it("receives KES by an M-Pesa prompt and credits the naira wallet", async () => {
        await route({ "receive:KES": { main: "o" } });
        const user = await createUser();
        og.collectMobileMoney.mockResolvedValue({ id: "og-c1", status: "INITIATED" });

        const transaction: any = await transactionService.createOGatewayCollectionTransaction({
            amount: 1_000, fromCurrency: "KES", toCurrency: "NGN",
            destination: { accountName: "Otieno Ouma", accountNumber: "+254712345678", accountType: "momo", network: "Safaricom M-Pesa" },
        }, user.id);
        expect(transaction.status).toBe("processing");
        expect(og.collectMobileMoney).toHaveBeenCalledWith(expect.objectContaining({ amount: 1_000, currency: "KES", network: "MPS_KE", accountNumber: "254712345678" }));

        await transactionService.handleOGatewayPayment({ reference_business: transaction.reference, status: "COMPLETED" });
        // ₦12,000 less 1% = ₦11,880
        expect(await walletBalance(user.id)).toBe(11_880);
        expect(await accountBalance(ogCashAccountCode("KES"))).toBe(12_000);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("tells the app which networks are off on the route's provider, and refuses one", async () => {
        const adminId = await route({ "send:KES": { main: "o" } });
        await platformSettingsService.updateSettings({ operations: { methodSwitches: { "send:KES@o": { networksOff: ["Mpesa"] }, "send:KES@y": { bank: false } } } }, adminId);
        // Only the provider sending KES now (OGateway) counts
        expect((await providerRoutesService.methodsTable())["send:KES"]).toEqual({ networksOff: ["Mpesa"] });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        await expect(send(user.id)).rejects.toMatchObject({ details: { code: "NETWORK_OFF" } });
        expect(og.payoutMobileMoney).not.toHaveBeenCalled();
        expect(await walletBalance(user.id)).toBe(50_000);
    });

    it("ends a receive whose prompt was never approved, after 30 minutes", async () => {
        await route({ "receive:KES": { main: "o" } });
        const user = await createUser();
        og.collectMobileMoney.mockResolvedValue({ id: "og-c9", status: "INITIATED" });
        const transaction: any = await transactionService.createOGatewayCollectionTransaction({
            amount: 100, fromCurrency: "KES", toCurrency: "NGN",
            destination: { accountName: "Precious", accountNumber: "+254705362461", accountType: "momo", network: "Mpesa" },
        }, user.id);
        og.getPayment.mockResolvedValue({ id: "og-c9", status: "INITIATED", reference_business: transaction.reference });

        await transactionService.pollOGatewayStatus(transaction.id);
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("processing");

        await exec().update(transactionsTable).set({ createdAt: new Date(Date.now() - 31 * 60_000) }).where(eq(transactionsTable.id, transaction.id));
        await transactionService.pollOGatewayStatus(transaction.id);
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("failed");
        expect(await walletBalance(user.id)).toBe(0);

        // Approved after all: completed and credited, once
        og.getPayment.mockResolvedValue({ id: "og-c9", status: "COMPLETED", reference_business: transaction.reference });
        await transactionService.pollOGatewayStatus(transaction.id);
        await transactionService.pollOGatewayStatus(transaction.id);
        expect((await transactionRepository.findById(transaction.id))?.status).toBe("completed");
        expect(await walletBalance(user.id)).toBeGreaterThan(0);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("accepts only webhooks signed with the secret", () => {
        const body = JSON.stringify({ reference_business: "SP_TX_1", status: "COMPLETED" });
        const good = crypto.createHmac("sha512", "whsec_test").update(body).digest("hex");
        expect(ogatewayService.verifyWebhookSignature(body, good)).toBe(true);
        expect(ogatewayService.verifyWebhookSignature(body, "0".repeat(128))).toBe(false);
        expect(ogatewayService.verifyWebhookSignature(body, undefined)).toBe(false);
    });
});
