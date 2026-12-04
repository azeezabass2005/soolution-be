import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    process.env.OGATEWAY_API_KEY = "live_test_key";
    process.env.FINCRA_SECRET_KEY = process.env.FINCRA_SECRET_KEY || "sk_test_key";
    process.env.YELLOWCARD_API_KEY = process.env.YELLOWCARD_API_KEY || "yc_test_key";
});

// YellowCard refuses; the backups are mocked (their helpers are real)
vi.mock("../src/services/yellowcard.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/yellowcard.service")>();
    return {
        ...actual,
        default: {
            ...(actual as any).default,
            getRates: vi.fn(async () => ({ rates: [{ code: "NGN", buy: 1500, sell: 1500 }, { code: "KES", buy: 150, sell: 150 }, { code: "XOF", buy: 600, sell: 600 }] })),
            getCountryConfig: vi.fn(async (_country: string, currency: string) => ({
                currency, send: true, receive: true, sendMin: 0, sendMax: 0, receiveMin: 0, receiveMax: 0, channelTypes: ["momo", "bank"],
            })),
            getNetworks: vi.fn(async () => ({ networks: [{ id: "net-1", name: "Mpesa", status: "active", accountNumberType: "phone", channelIds: ["ch-1"] }] })),
            getChannels: vi.fn(async () => ({ channels: [{ id: "ch-1", country: "KE", currency: "KES", channelType: "momo", rampType: "withdraw", status: "active" }] })),
            submitPaymentRequest: vi.fn(async () => { throw Object.assign(new Error("rejected"), { ycError: { message: "invalid destination" } }); }),
            submitCollectionRequest: vi.fn(async () => { throw Object.assign(new Error("rejected"), { ycError: { message: "collections are off for this channel" } }); }),
        },
    };
});
vi.mock("../src/services/ogateway.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/ogateway.service")>();
    const real = actual.default;
    return {
        ...actual,
        default: {
            ngnPerUnit: vi.fn(async () => 10),
            networkCode: real.networkCode.bind(real),
            verifyWebhookSignature: real.verifyWebhookSignature.bind(real),
            payoutMobileMoney: vi.fn(async () => ({ id: "og-1", status: "INITIATED" })),
            collectMobileMoney: vi.fn(),
            getPayment: vi.fn(),
        },
    };
});
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return {
        ...actual,
        default: {
            ngnPerUnit: vi.fn(async () => 2.5),
            createCheckout: vi.fn(async (input: any) => ({ link: `https://checkout.fincra.test/${input.reference}`, reference: "fcr-1" })),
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

import ogatewayService from "../src/services/ogateway.service";
import fincraService from "../src/services/fincra.service";
import yellowCardService from "../src/services/yellowcard.service";
import TransactionService from "../src/services/transaction.service";
import transactionRepository from "../src/repositories/transaction.repository";
import walletTransactionRepository from "../src/repositories/wallet-transaction.repository";
import platformSettingsService from "../src/services/platform-settings.service";
import reconciliationService from "../src/services/reconciliation.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import { REROUTED_REASON, ROLE_MAP } from "../src/common/constant";

const og = ogatewayService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const fincra = fincraService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const yc = yellowCardService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const transactionService = new TransactionService();
const FREE = { providerFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, rate: { percent: 0, fixed: 0 }, feeCurrency: "NGN", limits: { min: 0, max: 0 }, tiers: [] };

const setUp = async (routes: Record<string, unknown>) => {
    const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
    await platformSettingsService.updateSettings({
        operations: { routes },
        pricing: { send: { "NGN-KES": FREE, "NGN-KES@o": FREE }, receive: { "XOF-NGN": FREE, "XOF-NGN-CI": FREE, "XOF-NGN@f": FREE } },
    } as any, admin.id);
};

describe("backup provider: a refused payment is made through the backup, quietly", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("a KES send YellowCard refuses goes out through OGateway; the user sees one payment, in progress", async () => {
        await setUp({ "send:KES": { main: "y", backup: "o" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        const body = {
            reason: "gift", amount: 1_000, fromCurrency: "NGN", toCurrency: "KES", pin: TEST_PIN, idempotencyKey: "k-1",
            destination: { accountName: "Jane Doe", accountNumber: "+254712345678", accountType: "momo", country: "KE", network: "Mpesa" },
        };
        const sent: any = await transactionService.sendThroughRoute("yellowcard", body, user.id);

        expect(yc.submitPaymentRequest).toHaveBeenCalled();
        expect(og.payoutMobileMoney).toHaveBeenCalledWith(expect.objectContaining({ amount: 1_000, currency: "KES", network: "MPS_KE" }));
        expect(sent.detailType).toBe("ogateway");
        expect(sent.status).toBe("processing");
        // Charged once: 1,000 KES × ₦10
        expect(await walletBalance(user.id)).toBe(40_000);

        // The refused attempt is kept for the team, out of the user's lists
        const all = await transactionRepository.paginateHistory({ user: user.id }, { page: 1, limit: 10 });
        const refused: any = all.data.find((t: any) => t.detailType === "yellowcard");
        expect(refused?.cancelReason).toBe(REROUTED_REASON);
        const mine = await transactionRepository.paginateHistory({ user: user.id, hideFailedReceives: true }, { page: 1, limit: 10 });
        expect(mine.data.map((t: any) => t.detailType)).toEqual(["ogateway"]);
        const statement = await walletTransactionRepository.paginateForUser({ user: user.id }, { page: 1, limit: 20 });
        expect(statement.data.filter((w: any) => w.status === "failed")).toHaveLength(0);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("without a backup, the refusal reaches the user as before", async () => {
        await setUp({ "send:KES": { main: "y" } });
        const user = await createUser();
        await fundWallet(user.id, 50_000);
        await expect(transactionService.sendThroughRoute("yellowcard", {
            reason: "gift", amount: 1_000, fromCurrency: "NGN", toCurrency: "KES", pin: TEST_PIN,
            destination: { accountName: "Jane Doe", accountNumber: "+254712345678", accountType: "momo", country: "KE", network: "Mpesa" },
        }, user.id)).rejects.toMatchObject({ details: { code: "PROVIDER_REJECTED" } });
        expect(og.payoutMobileMoney).not.toHaveBeenCalled();
        expect(await walletBalance(user.id)).toBe(50_000);
    });

    it("an XOF top-up YellowCard refuses opens Fincra's payment page instead", async () => {
        await setUp({ "receive:XOF": { main: "y", backup: "f" } });
        const user = await createUser();
        const started: any = await transactionService.collectThroughRoute("yellowcard", {
            amount: 10_000, fromCurrency: "XOF", toCurrency: "NGN", topUp: true, idempotencyKey: "r-1",
            sender: { country: "CI" },
            destination: { accountName: "Awa Kone", accountNumber: "+2250700000000", accountType: "momo", country: "CI", network: "Orange" },
        }, user.id);
        expect(started.checkoutUrl).toMatch(/^https:\/\/checkout\.fincra\.test\//);
        expect(fincra.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ currency: "XOF", amount: 10_000, paymentMethods: ["mobile_money"] }));
        const mine = await transactionRepository.paginateHistory({ user: user.id, hideFailedReceives: true }, { page: 1, limit: 10 });
        expect(mine.data).toHaveLength(1);
        expect(mine.data[0]).toMatchObject({ detailType: "fincra", fromCurrency: "XOF", status: "processing" });
    });
});
