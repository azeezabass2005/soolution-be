import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    process.env.OGATEWAY_API_KEY = "live_test_key";
    process.env.OGATEWAY_WEBHOOK_SECRET = "whsec_test";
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
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        emailService = { sendNotificationEmail: vi.fn() };
    },
}));

import crypto from "crypto";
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

const route = async (routes: Record<string, unknown>) => {
    const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
    await platformSettingsService.updateSettings({ operations: { routes }, pricing: { send: { "NGN-KES@o": ONE_PERCENT }, receive: { "KES-NGN@o": ONE_PERCENT } } }, admin.id);
};
const send = (userId: string) => transactionService.createOGatewayPayoutTransaction("KES", {
    reason: "bills", amount: 1_000, pin: TEST_PIN,
    destination: { accountType: "momo", accountName: "Wanjiku Kamau", accountNumber: "0712345678", network: "M-Pesa" },
}, userId);

describe("OGateway (GHS and KES mobile money)", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        providerHealthService.clear("ogateway", "send", "KES");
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

    it("waits for funds when our KES wallet there is short, and new payments go to the backup", async () => {
        await route({ "send:KES": { main: "o", backup: "y" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        og.payoutMobileMoney.mockRejectedValue(new OGatewayError("Sorry, You do not have enough in your KES wallet. Your balance is KES0.00", 400));

        const transaction: any = await send(user.id);
        expect(transaction.status).toBe("awaiting_approval");
        // Not refunded: it goes out once the wallet is topped up
        expect(await walletBalance(user.id)).toBe(50_000 - 12_120);
        expect((await providerRoutesService.table())["send:KES"]).toBe("y");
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

    it("accepts only webhooks signed with the secret", () => {
        const body = JSON.stringify({ reference_business: "SP_TX_1", status: "COMPLETED" });
        const good = crypto.createHmac("sha512", "whsec_test").update(body).digest("hex");
        expect(ogatewayService.verifyWebhookSignature(body, good)).toBe(true);
        expect(ogatewayService.verifyWebhookSignature(body, "0".repeat(128))).toBe(false);
        expect(ogatewayService.verifyWebhookSignature(body, undefined)).toBe(false);
    });
});
