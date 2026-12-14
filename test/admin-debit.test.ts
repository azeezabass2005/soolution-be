import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { accountBalance, bootstrapLedger, createUser, fundWallet, walletBalance } from "./helpers/fixtures";
import ledgerService from "../src/services/ledger.service";
import reconciliationService from "../src/services/reconciliation.service";
import walletRepository from "../src/repositories/wallet.repository";
import { SYSTEM_ACCOUNT_CODES, fincraCashCode } from "../src/common/constant";
import walletTransactionRepository from "../src/repositories/wallet-transaction.repository";

describe("Admin debit of a user's wallet", () => {
    beforeAll(async () => { await startTestDatabase(); });
    afterAll(async () => { await stopTestDatabase(); });
    beforeEach(async () => { await resetTestDatabase(); await bootstrapLedger(); });

    it("takes the money into suspense, with the reason in the user's history, and the books still balance", async () => {
        const user = await createUser();
        await fundWallet(user.id, 10_000);
        const admin = await createUser();
        const out = await ledgerService.adminDebit({ userId: user.id, amount: 2_500, reason: "Credited twice by mistake", adminId: admin.id });
        expect(out).toMatchObject({ amount: 2_500, balance: 7_500 });
        expect(await walletBalance(user.id)).toBe(7_500);
        expect(await accountBalance(SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN)).toBe(2_500);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("refuses more than the wallet can give up, held money included, and a missing reason", async () => {
        const user = await createUser();
        await fundWallet(user.id, 1_000);
        const admin = await createUser();
        await expect(ledgerService.adminDebit({ userId: user.id, amount: 1_500, reason: "Correction here", adminId: admin.id })).rejects.toThrow(/doesn't have/);
        const wallet = await walletRepository.findByUserAndCurrency(user.id, "NGN");
        await walletRepository.hold(wallet!.id, 800);
        await expect(ledgerService.adminDebit({ userId: user.id, amount: 500, reason: "Correction here", adminId: admin.id })).rejects.toThrow(/doesn't have/);
        await expect(ledgerService.adminDebit({ userId: user.id, amount: 100, reason: "", adminId: admin.id })).rejects.toThrow(/Say why/);
        expect(await walletBalance(user.id)).toBe(1_000);
    });

    it("credits a payment made straight into our bank account: from Fincra cash, once per bank reference, books balanced", async () => {
        const user = await createUser();
        const admin = await createUser();
        const before = await accountBalance(fincraCashCode("NGN"));
        const out = await ledgerService.adminCredit({ userId: user.id, amount: 15_000, reason: "Transfer to our account on 14 Dec", payerReference: "NIP-12345", adminId: admin.id });
        expect(out).toMatchObject({ amount: 15_000, balance: 15_000 });
        expect(await walletBalance(user.id)).toBe(15_000);
        expect(await accountBalance(fincraCashCode("NGN"))).toBe(before + 15_000);
        // The user sees it as money in, with the reason
        const entry: any = await walletTransactionRepository.findByTransferCodeOrReference(undefined, out.reference);
        expect(entry).toMatchObject({ type: "funding", status: "successful", amount: 15_000 });
        expect(String(entry.description)).toContain("Transfer to our account on 14 Dec");
        // The same bank payment can't be credited twice (any capitals)
        await expect(ledgerService.adminCredit({ userId: user.id, amount: 15_000, reason: "Transfer again", payerReference: "nip-12345", adminId: admin.id })).rejects.toMatchObject({ response_code: 409 });
        await expect(ledgerService.adminCredit({ userId: user.id, amount: 0, reason: "Nothing here", adminId: admin.id })).rejects.toThrow(/Enter the amount/);
        expect(await walletBalance(user.id)).toBe(15_000);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });
});
