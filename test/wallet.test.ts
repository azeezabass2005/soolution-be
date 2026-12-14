import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Payment providers are mocked: these tests are about our database logic
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return {
        ...actual,
        default: {
            createVirtualAccount: vi.fn(),
            getVirtualAccount: vi.fn(),
            createPayout: vi.fn(),
            getPayout: vi.fn(async () => null),
            listBanks: vi.fn(async () => []),
            resolveAccount: vi.fn(),
        },
    };
});
vi.mock("../src/services/fx-rate.service", () => ({
    default: { ngnPerUnit: vi.fn(async () => ({ rate: 100, providerRate: 98, source: "yellowcard" })) },
}));

import fincraService, { FincraError } from "../src/services/fincra.service";
import fincraWebhookService from "../src/services/fincra-webhook.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { TEST_PIN, accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import WalletService from "../src/services/wallet.service";
import platformSettingsService from "../src/services/platform-settings.service";
import fxExchangeService from "../src/services/fx-exchange.service";
import walletTransactionRepository from "../src/repositories/wallet-transaction.repository";
import walletRepository from "../src/repositories/wallet.repository";
import userRepository from "../src/repositories/user.repository";
import verificationRepository from "../src/repositories/verification.repository";
import identityService from "../src/services/identity.service";
import reconciliationService from "../src/services/reconciliation.service";
import { SYSTEM_ACCOUNT_CODES, fincraCashCode, fincraPayoutInflightCode, userWalletAccountCode } from "../src/common/constant";
import { WALLET_LIMITS } from "../src/config/wallet-limits.config";
import { encryptIdentity } from "../src/utils/identity-crypto.utils";
import NotificationService from "../src/utils/notification.utils";

const fincra = fincraService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const walletService = new WalletService();
const NGN_CASH = fincraCashCode("NGN");
const NGN_INFLIGHT = fincraPayoutInflightCode("NGN");

/** A user whose NGN wallet has Fincra virtual account `vaId` */
async function userWithAccount(vaId: string) {
    const user = await createUser();
    const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
    await walletRepository.update(wallet!.id, { dvaProvider: "fincra", dvaExternalId: vaId, dvaAccountNumber: "9900112233", isDVAProvisioned: true });
    return user;
}

const deposit = (reference: string, virtualAccount: string, amountReceived: number, fee = 0) => ({
    event: "collection.successful",
    data: { reference, virtualAccount, sourceAmount: amountReceived + fee, amountReceived, fee, destinationCurrency: "NGN", status: "successful" },
});

describe("WalletService", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        fincra.getPayout.mockResolvedValue(null);
        await resetTestDatabase();
        await bootstrapLedger();
    });

    describe("NGN account (Fincra virtual account)", () => {
        it("opens one for a verified user, keyed by the wallet", async () => {
            const user = await createUser();
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            fincra.createVirtualAccount.mockResolvedValue({
                _id: "65f0a1b2c3d4e5f6a7b8c9d0",
                status: "approved",
                accountInformation: { accountNumber: "9012345678", bankName: "Wema Bank", accountName: "Ada Lovelace" },
            });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            const provisioned = await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(provisioned).toMatchObject({ isDVAProvisioned: true, dvaAccountNumber: "9012345678", dvaBankName: "Wema Bank", dvaProvider: "fincra" });
            expect(fincra.createVirtualAccount).toHaveBeenCalledWith(expect.objectContaining({ bvn: "22212345678", firstName: "Ada", lastName: "Lovelace", channel: "moniepoint", merchantReference: `sp-va-${wallet!.id}` }));

            // Asking again doesn't open another
            await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(fincra.createVirtualAccount).toHaveBeenCalledTimes(1);
        });

        it("falls back to Fincra's default bank when it refuses Moniepoint", async () => {
            const user = await createUser();
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            fincra.createVirtualAccount
                .mockRejectedValueOnce(new FincraError("channel not enabled", 422))
                .mockResolvedValueOnce({ _id: "65f0a1b2c3d4e5f6a7b8c9d2", status: "approved", accountInformation: { accountNumber: "9012345670", bankName: "Globus Bank" } });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            const provisioned = await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(provisioned).toMatchObject({ isDVAProvisioned: true, dvaBankName: "Globus Bank" });
            expect(fincra.createVirtualAccount).toHaveBeenLastCalledWith(expect.not.objectContaining({ channel: expect.anything() }));
        });

        it("waits for Fincra's approval webhook when the account is pending", async () => {
            const user = await createUser();
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            fincra.createVirtualAccount.mockResolvedValue({ _id: "65f0a1b2c3d4e5f6a7b8c9d1", status: "pending" });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            const pending = await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(pending).toMatchObject({ isDVAProvisioned: false, dvaStatus: "pending" });

            await fincraWebhookService.handle({
                event: "virtualaccount.approved",
                data: { id: "65f0a1b2c3d4e5f6a7b8c9d1", status: "approved", accountInformation: { accountNumber: "9012345679", bankName: "Globus Bank" } },
            });
            expect(await walletRepository.findById(wallet!.id)).toMatchObject({ isDVAProvisioned: true, dvaAccountNumber: "9012345679" });
        });

        it("opens it in the BVN's own name, not the one typed at sign-up", async () => {
            // Typed a middle name as the last name; the BVN says Ada (Chioma) Okafor
            const user = await createUser({ firstName: "Ada", lastName: "Chioma" } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified", firstName: "ADA", middleName: "CHIOMA", lastName: "OKAFOR" } as any);
            fincra.createVirtualAccount.mockResolvedValue({ _id: "65f0a1b2c3d4e5f6a7b8c9e0", status: "pending" });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            const pending = await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(fincra.createVirtualAccount).toHaveBeenCalledWith(expect.objectContaining({ firstName: "ADA", lastName: "OKAFOR" }));
            expect(pending).toMatchObject({ dvaNameSource: "bvn" });
        });

        it("asks once more with the BVN's name when Fincra declined the typed one, then stops", async () => {
            const user = await createUser({ firstName: "Ada", lastName: "Chioma" } as any);
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            // Declined earlier, when it was asked for with the typed name
            await walletRepository.update(wallet!.id, { dvaProvider: "fincra", dvaExternalId: "65f0a1b2c3d4e5f6a7b8c9e1", dvaStatus: "declined" });
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified", firstName: "ADA", lastName: "OKAFOR" } as any);
            fincra.createVirtualAccount.mockResolvedValue({ _id: "65f0a1b2c3d4e5f6a7b8c9e2", status: "approved", accountInformation: { accountNumber: "9012345611", bankName: "Moniepoint", accountName: "ADA OKAFOR" } });

            expect(await walletService.retryDeclinedAccountNumbers()).toEqual({ scanned: 1, ready: 1 });
            expect(fincra.createVirtualAccount).toHaveBeenCalledWith(expect.objectContaining({ firstName: "ADA", lastName: "OKAFOR", merchantReference: `sp-va-${wallet!.id}-bvn` }));
            expect(await walletRepository.findById(wallet!.id)).toMatchObject({ isDVAProvisioned: true, dvaAccountNumber: "9012345611", dvaNameSource: "bvn" });
        });

        it("doesn't ask again when the BVN's name was already declined", async () => {
            const user = await createUser();
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            await walletRepository.update(wallet!.id, { dvaProvider: "fincra", dvaExternalId: "65f0a1b2c3d4e5f6a7b8c9e3", dvaStatus: "declined", dvaNameSource: "bvn" });
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified", firstName: "ADA", lastName: "OKAFOR" } as any);

            await expect(walletService.provisionDVA(wallet!.id, { id: user.id })).rejects.toMatchObject({ response_code: 409 });
            expect(await walletService.retryDeclinedAccountNumbers()).toEqual({ scanned: 0, ready: 0 });
            expect(fincra.createVirtualAccount).not.toHaveBeenCalled();
        });

        it("fills in the BVN name parts from the passed Smile ID job for users verified before they were kept", async () => {
            const user = await createUser({ firstName: "Ada", lastName: "Chioma" } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            await verificationRepository.create({ user: user.id, kind: "bvn", status: "passed" } as any);
            const status = vi.spyOn((identityService as any).smileId, "getJobStatus").mockResolvedValue({
                job_complete: true,
                result: { PersonalInfo: { FirstName: "ADA", MiddleName: "CHIOMA", LastName: "OKAFOR" } },
            });
            fincra.createVirtualAccount.mockResolvedValue({ _id: "65f0a1b2c3d4e5f6a7b8c9e4", status: "pending" });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(fincra.createVirtualAccount).toHaveBeenCalledWith(expect.objectContaining({ firstName: "ADA", lastName: "OKAFOR" }));
            expect((await userRepository.findById(user.id))?.identity).toMatchObject({ firstName: "ADA", middleName: "CHIOMA", lastName: "OKAFOR" });
            // The profile name now matches the BVN, in normal capitals
            expect(await userRepository.findById(user.id)).toMatchObject({ firstName: "Ada", lastName: "Okafor" });
            status.mockRestore();
        });

        it("backfills verified users once: profile name set to the BVN's, and not looked up again", async () => {
            const wrong = await createUser({ firstName: "Ada", lastName: "Chioma" } as any);
            await userRepository.updateIdentity(wrong.id, { status: "verified", verifiedAt: new Date() } as any);
            await verificationRepository.create({ user: wrong.id, kind: "bvn", status: "passed" } as any);
            const right = await createUser({ firstName: "Bola", lastName: "Ade" } as any);
            await userRepository.updateIdentity(right.id, { status: "verified", verifiedAt: new Date() } as any);
            await verificationRepository.create({ user: right.id, kind: "bvn", status: "passed" } as any);
            const status = vi.spyOn((identityService as any).smileId, "getJobStatus").mockImplementation(async (ref: any) => ({
                job_complete: true,
                result: { PersonalInfo: ref.userId.startsWith(wrong.id) ? { FirstName: "ADA", MiddleName: "CHIOMA", LastName: "OKAFOR" } : { FirstName: "BOLA", LastName: "ADE" } },
            }));

            expect(await identityService.backfillBvnNames()).toEqual({ scanned: 2, filled: 2 });
            expect(await userRepository.findById(wrong.id)).toMatchObject({ firstName: "Ada", lastName: "Okafor" });
            // Already right apart from capitals: left as typed
            expect(await userRepository.findById(right.id)).toMatchObject({ firstName: "Bola", lastName: "Ade" });
            expect(await identityService.backfillBvnNames()).toEqual({ scanned: 0, filled: 0 });
            expect(status).toHaveBeenCalledTimes(2);
            status.mockRestore();
        });

        it("when Smile ID gave only the full name, tries its usual orders until Fincra accepts one, then keeps it", async () => {
            // Typed "Daniel Leon " at sign-up; the BVN is LEON DANIEL OLUWASEUN (surname first)
            const user = await createUser({ firstName: "Daniel ", lastName: "Leon " } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            await verificationRepository.create({ user: user.id, kind: "bvn", status: "passed" } as any);
            const status = vi.spyOn((identityService as any).smileId, "getJobStatus").mockResolvedValue({ job_complete: true, result: { FullName: "LEON DANIEL OLUWASEUN" } });
            const mismatch = () => new FincraError("BVN doesn't match the provided name (reference x, bank moniepoint)", 422);
            fincra.createVirtualAccount.mockImplementation(async (input: any) => {
                if (input.firstName === "DANIEL" && input.lastName === "LEON") return { _id: "65f0a1b2c3d4e5f6a7b8c9f0", status: "approved", accountInformation: { accountNumber: "9012345622", bankName: "Moniepoint", accountName: "DANIEL LEON" } };
                throw mismatch();
            });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            const opened = await walletService.provisionDVA(wallet!.id, { id: user.id });
            expect(opened).toMatchObject({ isDVAProvisioned: true, dvaAccountNumber: "9012345622", dvaNameSource: "bvn" });
            // A name mismatch isn't the bank's fault: never retried at the default bank
            expect(fincra.createVirtualAccount.mock.calls.every(([input]: any[]) => input.channel === "moniepoint")).toBe(true);
            // Each request has its own reference
            const refs = fincra.createVirtualAccount.mock.calls.map(([input]: any[]) => input.merchantReference);
            expect(new Set(refs).size).toBe(refs.length);
            expect((await userRepository.findById(user.id))?.identity).toMatchObject({ firstName: "DANIEL", lastName: "LEON", verifiedName: "LEON DANIEL OLUWASEUN" });
            status.mockRestore();
        });

        it("tells the user to contact support when no name matches, and doesn't ask Fincra again straight away", async () => {
            const user = await createUser({ firstName: "Daniel", lastName: "Leon" } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified", verifiedName: "LEON DANIEL" } as any);
            fincra.createVirtualAccount.mockRejectedValue(new FincraError("BVN doesn't match the provided name", 422));
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            await expect(walletService.provisionDVA(wallet!.id, { id: user.id })).rejects.toMatchObject({ response_code: 422 });
            const calls = fincra.createVirtualAccount.mock.calls.length;
            expect(calls).toBe(2); // "Daniel Leon" and "Leon Daniel": the same pair whichever way it came
            await expect(walletService.provisionDVA(wallet!.id, { id: user.id })).rejects.toMatchObject({ response_code: 422 });
            expect(fincra.createVirtualAccount.mock.calls.length).toBe(calls);
        });

        it("opens the account with the name the user says is on their BVN, and makes it their account name", async () => {
            // Smile ID gave no name; the profile says "Daniel Leon" but the BVN is KOKOU DANIEL LEON
            const user = await createUser({ firstName: "Daniel", lastName: "Leon" } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            fincra.createVirtualAccount.mockImplementation(async (input: any) => {
                if (input.firstName === "Kokou" && input.lastName === "Leon") return { _id: "65f0a1b2c3d4e5f6a7b8c9f1", status: "approved", accountInformation: { accountNumber: "9012345623", bankName: "Moniepoint", accountName: "KOKOU LEON" } };
                throw new FincraError("BVN doesn't match the provided name", 422);
            });
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");

            await expect(walletService.provisionDVA(wallet!.id, { id: user.id })).rejects.toMatchObject({ response_code: 422, details: { code: "DVA_NAME_MISMATCH" } });
            // A wrong typed name is refused with a plain message, and the next one is tried at once
            await expect(walletService.provisionDVA(wallet!.id, { id: user.id }, { nameOnBvn: "Daniel  Leon" })).rejects.toMatchObject({ response_code: 422 });
            const opened = await walletService.provisionDVA(wallet!.id, { id: user.id }, { nameOnBvn: "Kokou Daniel Leon" });
            expect(opened).toMatchObject({ isDVAProvisioned: true, dvaAccountNumber: "9012345623" });
            expect(await userRepository.findById(user.id)).toMatchObject({ firstName: "Kokou", lastName: "Leon" });
        });

        it("limits typed names to a few a day", async () => {
            const user = await createUser({ firstName: "Daniel", lastName: "Leon" } as any);
            await userRepository.updateIdentity(user.id, { bvnEnc: encryptIdentity("22212345678"), status: "verified" } as any);
            fincra.createVirtualAccount.mockRejectedValue(new FincraError("BVN doesn't match the provided name", 422));
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            for (const name of ["Ab Cd", "Ef Gh", "Ij Kl", "Mn Op", "Qr St"]) {
                await expect(walletService.provisionDVA(wallet!.id, { id: user.id }, { nameOnBvn: name })).rejects.toMatchObject({ response_code: 422 });
            }
            await expect(walletService.provisionDVA(wallet!.id, { id: user.id }, { nameOnBvn: "Uv Wx" })).rejects.toMatchObject({ response_code: 429 });
        });

        it("asks unverified users to verify first", async () => {
            const user = await createUser({ identityStatus: "unverified" } as any);
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            await expect(walletService.provisionDVA(wallet!.id, { id: user.id })).rejects.toMatchObject({ response_code: 403 });
            expect(fincra.createVirtualAccount).not.toHaveBeenCalled();
        });
    });

    describe("funding (Fincra collection.successful)", () => {
        it("credits what Fincra settled, once, however often the webhook arrives", async () => {
            const user = await userWithAccount("va-1");
            // ₦5,000 sent; Fincra kept its 1% (₦50), the whole default 1% fee, so nothing more is taken
            await fincraWebhookService.handle(deposit("fc-ref-1", "va-1", 4950, 50));
            await fincraWebhookService.handle(deposit("fc-ref-1", "va-1", 4950, 50));

            expect(await walletBalance(user.id)).toBe(4950);
            expect(await accountBalance(NGN_CASH)).toBe(4950);
            expect(await accountBalance(userWalletAccountCode(user.id, "NGN"))).toBe(4950);
            const history = await walletService.getTransactionHistory(user.id, { page: 1, limit: 10, type: "funding" });
            expect(history.data).toHaveLength(1);
        });

        it("emails the user once when their wallet is funded", async () => {
            const send = vi.spyOn(NotificationService.prototype, "sendNotification").mockResolvedValue({ email: true, whatsapp: false });
            const user = await userWithAccount("va-mail");
            await fincraWebhookService.handle(deposit("fc-mail", "va-mail", 4950, 50));
            await fincraWebhookService.handle(deposit("fc-mail", "va-mail", 4950, 50));
            // The notifier tells the user (once, however often it runs or the webhook repeats)
            const { default: userNoticesService } = await import("../src/services/user-notices.service");
            await userNoticesService.run({ graceSeconds: 0 });
            await userNoticesService.run({ graceSeconds: 0 });
            expect(send).toHaveBeenCalledTimes(1);
            const [to, message] = send.mock.calls[0] as any[];
            expect(to.id).toBe(user.id);
            expect(message.title).toBe("Your wallet has been funded");
            expect(message.message).toContain("NGN 4,950.00");
            send.mockRestore();
        });

        it("credits once when duplicate webhooks arrive at the same time", async () => {
            const user = await userWithAccount("va-2");
            const results = await Promise.all([1, 2, 3].map(() => walletService.processFunding(deposit("fc-race", "va-2", 990, 10).data)));
            expect(results.filter(Boolean)).toHaveLength(1);
            expect(await walletBalance(user.id)).toBe(990);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("holds unmatched money in suspense once instead of dropping it", async () => {
            await fincraWebhookService.handle(deposit("fc-orphan", "unknown-va", 2500));
            await fincraWebhookService.handle(deposit("fc-orphan", "unknown-va", 2500));
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN)).toBe(2500);
            expect(await accountBalance(NGN_CASH)).toBe(2500);
        });

        it("holds unmatched money once when retries arrive at the same time", async () => {
            await Promise.all([1, 2, 3].map(() => fincraWebhookService.handle(deposit("fc-orphan-race", "unknown-va", 700))));
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN)).toBe(700);
            expect(await accountBalance(NGN_CASH)).toBe(700);
        });

        it("never credits a deposit that is already held in suspense", async () => {
            const user = await userWithAccount("va-3");
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            await walletRepository.update(wallet!.id, { status: "frozen" } as any);
            await fincraWebhookService.handle(deposit("fc-held", "va-3", 900)); // held: wallet frozen
            await walletRepository.update(wallet!.id, { status: "active" } as any);
            await fincraWebhookService.handle(deposit("fc-held", "va-3", 900)); // Fincra's retry
            expect(await walletBalance(user.id)).toBe(0);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN)).toBe(900);
            expect(await accountBalance(NGN_CASH)).toBe(900);
        });
    });

    describe("withdrawals (Fincra NGN payouts)", () => {
        it("holds a withdrawal over the approval limit until an admin decides, and a rejection gives the money back", async () => {
            const { default: approvalService } = await import("../src/services/approval.service");
            const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
            await platformSettingsService.updateSettings({ operations: { approvals: { thresholdNgn: 3_000 } } }, ADMIN_ID);
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            const withdrawal = await walletService.initiateWithdrawal(user.id, 4000, "058", "0123456789", "Ada Lovelace", TEST_PIN);
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(withdrawal.status).toBe("pending");
            expect(await walletBalance(user.id)).toBe(6000);
            // The status check doesn't refund a held withdrawal however long it waits
            expect((await walletService.verifyAndUpdateTransfer(user.id, withdrawal.id)).message).toBe("Waiting for approval");

            const [hold] = await approvalService.list("pending");
            expect(hold).toMatchObject({ kind: "withdrawal", reference: withdrawal.reference, amountNgn: 4000 });
            await approvalService.reject(hold.id, ADMIN_ID, "Unusual activity");
            expect(await walletBalance(user.id)).toBe(10_000);
            expect(await accountBalance(NGN_INFLIGHT)).toBe(0);

            // Approved: sent to Fincra as it would have been at once
            const second = await walletService.initiateWithdrawal(user.id, 4000, "058", "0123456789", "Ada Lovelace", TEST_PIN);
            fincra.createPayout.mockResolvedValue({ reference: "FP_H", status: "processing" });
            const [next] = await approvalService.list("pending");
            expect(await approvalService.approve(next.id, ADMIN_ID)).toMatchObject({ outcome: "approved" });
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({ customerReference: second.reference, amount: 4000 }));
            expect((await walletTransactionRepository.findById(second.id))?.status).toBe("processing");
            await platformSettingsService.updateSettings({ operations: { approvals: { thresholdNgn: 500_000 } } }, ADMIN_ID);
        });

        it("debits, pays out with our reference, then settles once on payout.successful", async () => {
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_1", status: "processing" });

            const withdrawal = await walletService.initiateWithdrawal(user.id, 4000, "058", "0123456789", "Ada Lovelace", TEST_PIN);
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({
                customerReference: withdrawal.reference,
                sourceCurrency: "NGN",
                destinationCurrency: "NGN",
                amount: 4000,
                paymentDestination: "bank_account",
                beneficiary: expect.objectContaining({ firstName: "Ada", lastName: "Lovelace", accountNumber: "0123456789", bankCode: "058", country: "NG" }),
            }));
            expect(await walletBalance(user.id)).toBe(6000);
            expect(await accountBalance(NGN_INFLIGHT)).toBe(-4000);
            const processing = await walletTransactionRepository.findById(withdrawal.id);
            expect(processing?.status).toBe("processing");

            const success = { event: "payout.successful", data: { customerReference: withdrawal.reference, reference: "FP_1", status: "successful" } };
            await Promise.all([fincraWebhookService.handle(success), fincraWebhookService.handle(success)]);
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("successful");
            expect(await accountBalance(NGN_INFLIGHT)).toBe(0);
            expect(await accountBalance(NGN_CASH)).toBe(6000);
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            expect(wallet?.ledgerBalance).toBe(6000);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("refunds once on payout.failed", async () => {
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_2", status: "processing" });

            const withdrawal = await walletService.initiateWithdrawal(user.id, 3000, "058", "0123456789", "Ada", TEST_PIN);
            const failed = { event: "payout.failed", data: { customerReference: withdrawal.reference, reference: "FP_2", status: "failed", reason: "Account closed" } };
            await Promise.all([fincraWebhookService.handle(failed), fincraWebhookService.handle(failed)]);
            expect(await walletBalance(user.id)).toBe(10_000);
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("failed");
            expect(await accountBalance(NGN_INFLIGHT)).toBe(0);
            const history = await walletService.getTransactionHistory(user.id, { page: 1, limit: 10, type: "reversal" });
            expect(history.data).toHaveLength(1);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("never refunds a paid withdrawal, nor settles a refunded one, whatever arrives later", async () => {
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_4", status: "processing" });
            const paid = await walletService.initiateWithdrawal(user.id, 1000, "058", "0123456789", "Ada", TEST_PIN);
            const refunded = await walletService.initiateWithdrawal(user.id, 2000, "058", "0123456789", "Ada", TEST_PIN);

            const ev = (event: string, ref: string) => ({ event, data: { customerReference: ref, reference: "FP_4", status: event.split(".")[1] } });
            await fincraWebhookService.handle(ev("payout.successful", paid.reference));
            await fincraWebhookService.handle(ev("payout.failed", paid.reference));
            await fincraWebhookService.handle(ev("payout.failed", refunded.reference));
            await fincraWebhookService.handle(ev("payout.successful", refunded.reference));

            expect((await walletTransactionRepository.findById(paid.id))?.status).toBe("successful");
            expect((await walletTransactionRepository.findById(refunded.id))?.status).toBe("failed");
            expect(await walletBalance(user.id)).toBe(9000);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("reverses the debit when Fincra refuses the payout", async () => {
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockRejectedValue(new FincraError("Invalid account number", 422));

            await expect(walletService.initiateWithdrawal(user.id, 2000, "058", "0123456789", "Ada", TEST_PIN)).rejects.toMatchObject({ response_code: 400 });
            expect(await walletBalance(user.id)).toBe(10_000);
            const history = await walletService.getTransactionHistory(user.id, { page: 1, limit: 10, type: "withdrawal" });
            expect(history.data[0].status).toBe("failed");
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("never fails a withdrawal because our Fincra balance is low: it waits in progress, then goes out once topped up", async () => {
            const { default: approvalService } = await import("../src/services/approval.service");
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockRejectedValue(new FincraError("Insufficient balance", 400));

            const withdrawal = await walletService.initiateWithdrawal(user.id, 2000, "058", "0123456789", "Ada", TEST_PIN);
            expect(withdrawal.status).toBe("pending");
            expect(await walletBalance(user.id)).toBe(8000);
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("pending");
            // The status check leaves it alone
            expect((await walletService.verifyAndUpdateTransfer(user.id, withdrawal.id)).message).toBe("Waiting for approval");
            const [hold] = await approvalService.list("pending");
            expect(hold).toMatchObject({ kind: "withdrawal", reference: withdrawal.reference, waitingForFunds: { reason: "Insufficient balance" } });

            // Still too low on the automatic retry: stays waiting
            expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 0, waiting: 1 });
            expect(await approvalService.list("pending")).toHaveLength(1);

            // Topped up: it goes out
            fincra.createPayout.mockResolvedValue({ reference: "FP_W", status: "processing" });
            expect(await approvalService.retryWaitingForFunds()).toEqual({ sent: 1, waiting: 0 });
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("processing");
            expect(await approvalService.list("pending")).toHaveLength(0);
            expect(await walletBalance(user.id)).toBe(8000);
        });

        it("keeps the debit when Fincra times out but has the payout", async () => {
            const user = await createUser();
            await fundWallet(user.id, 10_000);
            fincra.createPayout.mockRejectedValue(new FincraError("Fincra unreachable: timeout", 504));
            fincra.getPayout.mockResolvedValue({ reference: "FP_3", status: "processing" });

            const withdrawal = await walletService.initiateWithdrawal(user.id, 2000, "058", "0123456789", "Ada", TEST_PIN);
            expect(await walletBalance(user.id)).toBe(8000);
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("processing");

            // The status check later finds it paid
            fincra.getPayout.mockResolvedValue({ reference: "FP_3", status: "successful" });
            await walletService.verifyAndUpdateTransfer(user.id, withdrawal.id);
            expect((await walletTransactionRepository.findById(withdrawal.id))?.status).toBe("successful");
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("refuses to withdraw more than the balance", async () => {
            const user = await createUser();
            await fundWallet(user.id, 1500);
            await expect(walletService.initiateWithdrawal(user.id, 2000, "058", "0123456789", "Ada", TEST_PIN)).rejects.toMatchObject({ response_code: 400 });
            expect(fincra.createPayout).not.toHaveBeenCalled();
            expect(await walletBalance(user.id)).toBe(1500);
        });

        it("rejects a wrong PIN and locks after too many attempts", async () => {
            const user = await createUser();
            await fundWallet(user.id, 5000);
            for (let i = 0; i < WALLET_LIMITS.MAX_PIN_ATTEMPTS; i++) {
                await expect(walletService.initiateWithdrawal(user.id, 1000, "058", "0123456789", "Ada", "9999")).rejects.toMatchObject({ response_code: 401 });
            }
            // Locked now, even with the right PIN
            await expect(walletService.initiateWithdrawal(user.id, 1000, "058", "0123456789", "Ada", TEST_PIN)).rejects.toMatchObject({ response_code: 429 });
        });
    });

    describe("debit guard", () => {
        it("never lets concurrent debits overdraw a wallet", async () => {
            const user = await createUser();
            await fundWallet(user.id, 1000);
            const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
            const results = await Promise.allSettled(Array.from({ length: 5 }, () => walletService.debitBalance(wallet!.id, 400)));
            expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
            expect(await walletBalance(user.id)).toBe(200);
        });
    });

    describe("admin pricing", () => {
        const admin = "00000000-0000-4000-8000-000000000001";

        it("charges 1% capped at ₦500 in total: Fincra's part (capped at ₦300) plus SolutionPay's, once", async () => {
            await platformSettingsService.updateSettings({ pricing: { funding: { NGN: {
                providerFee: { percent: 1, fixed: 0, min: 0, cap: 300 },
                customerFee: { percent: 1, fixed: 0, min: 0, cap: 500 },
            } } } }, admin);
            const user = await userWithAccount("va-fee");
            // ₦100,000 sent: 1% is ₦1,000, capped at ₦500 in total. Fincra kept ₦300, SolutionPay takes ₦200.
            await fincraWebhookService.handle(deposit("fc-fee", "va-fee", 99_700, 300));
            await fincraWebhookService.handle(deposit("fc-fee", "va-fee", 99_700, 300));
            expect(await walletBalance(user.id)).toBe(99_500);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(200);
            expect(await accountBalance(NGN_CASH)).toBe(99_700);
            const [row] = (await walletService.getTransactionHistory(user.id, { page: 1, limit: 5, type: "funding" })).data;
            expect(row).toMatchObject({ amount: 99_500, fee: 200 });

            // ₦20,000 sent: 1% is ₦200, all Fincra's (under its ₦300 cap): nothing more is taken
            await fincraWebhookService.handle(deposit("fc-fee-2", "va-fee", 19_800, 200));
            expect(await walletBalance(user.id)).toBe(99_500 + 19_800);
            // ₦40,000 sent: 1% is ₦400; Fincra stops at ₦300, SolutionPay takes the other ₦100
            await fincraWebhookService.handle(deposit("fc-fee-3", "va-fee", 39_700, 300));
            expect(await walletBalance(user.id)).toBe(99_500 + 19_800 + 39_600);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(300);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("charges the withdrawal fee on top, keeps it on success, refunds it on failure", async () => {
            // Fincra's ₦50 passed on, plus SolutionPay's 1% held between ₦100 and ₦500
            await platformSettingsService.updateSettings({ pricing: { withdrawal: { NGN: {
                providerFee: { percent: 0, fixed: 50, min: 0, cap: 0 },
                platformFee: { percent: 1, fixed: 0, min: 100, cap: 500 },
            } } } }, admin);
            const user = await createUser();
            await fundWallet(user.id, 100_000);
            fincra.createPayout.mockResolvedValue({ reference: "FP_FEE", status: "processing" });

            const paid = await walletService.initiateWithdrawal(user.id, 5_000, "058", "0123456789", "Ada", TEST_PIN); // fee 50 + 100
            const failed = await walletService.initiateWithdrawal(user.id, 80_000, "058", "0123456789", "Ada", TEST_PIN); // fee 50 + 500 (capped)
            expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({ amount: 5_000 }));
            expect(await walletBalance(user.id)).toBe(100_000 - 5_150 - 80_550);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(700);

            await fincraWebhookService.handle({ event: "payout.successful", data: { customerReference: paid.reference, status: "successful" } });
            await fincraWebhookService.handle({ event: "payout.failed", data: { customerReference: failed.reference, status: "failed" } });
            expect(await walletBalance(user.id)).toBe(100_000 - 5_150);
            expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(150);
            expect(await accountBalance(NGN_INFLIGHT)).toBe(0);
            expect((await walletRepository.findByUserAndCurrency(user.id, "NGN"))?.ledgerBalance).toBe(100_000 - 5_150);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("refuses a withdrawal the balance can't cover with its fee", async () => {
            await platformSettingsService.updateSettings({ pricing: { withdrawal: { NGN: { platformFee: { percent: 0, fixed: 100, min: 0, cap: 0 } } } } }, admin);
            const user = await createUser();
            await fundWallet(user.id, 5_000);
            await expect(walletService.initiateWithdrawal(user.id, 5_000, "058", "0123456789", "Ada", TEST_PIN)).rejects.toMatchObject({ response_code: 400 });
            expect(fincra.createPayout).not.toHaveBeenCalled();
        });
    });

    describe("FX exchange", () => {
        it("quotes, executes once, and books both currencies", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            await walletService.getOrCreateWallet(user.id, "GHS"); // opened before wallets were switched off

            const quote = await fxExchangeService.quote(user.id, { fromCurrency: "NGN", toCurrency: "GHS", amount: 10_000 });
            expect(quote).toMatchObject({ fromAmount: 10_000, toAmount: 100, rate: 100 });

            const result = await fxExchangeService.execute(user.id, quote.id, TEST_PIN);
            expect(result.fromWallet.balance).toBe(40_000);
            expect(result.toWallet.balance).toBe(100);
            expect(result.transactions).toHaveLength(2);
            expect(result.transactions[0].reference.endsWith("-OUT")).toBe(true);

            await expect(fxExchangeService.execute(user.id, quote.id, TEST_PIN)).rejects.toMatchObject({ response_code: 409 });
            expect(await walletBalance(user.id, "GHS")).toBe(100);
            expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
        });

        it("rolls back (and releases the quote) when the balance is short", async () => {
            const user = await createUser();
            await fundWallet(user.id, 5000);
            await walletService.getOrCreateWallet(user.id, "GHS");
            const quote = await fxExchangeService.quote(user.id, { fromCurrency: "NGN", toCurrency: "GHS", amount: 10_000 });

            await expect(fxExchangeService.execute(user.id, quote.id, TEST_PIN)).rejects.toMatchObject({ response_code: 400 });
            expect(await walletBalance(user.id)).toBe(5000);
            expect(await walletBalance(user.id, "GHS")).toBe(0);

            // The quote was not consumed: once funded, the same quote works
            await fundWallet(user.id, 5000);
            await expect(fxExchangeService.execute(user.id, quote.id, TEST_PIN)).resolves.toMatchObject({ toAmount: 100 });
        });

        it("won't open another wallet while only NGN is offered", async () => {
            const user = await createUser();
            await fundWallet(user.id, 50_000);
            await expect(walletService.createWallet(user.id, "GHS")).rejects.toMatchObject({ response_code: 403 });
            await expect(fxExchangeService.quote(user.id, { fromCurrency: "NGN", toCurrency: "GHS", amount: 10_000 })).rejects.toMatchObject({ response_code: 403 });
            expect(await walletRepository.findByUserAndCurrency(user.id, "GHS")).toBeUndefined();
        });
    });
});
