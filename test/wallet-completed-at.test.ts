import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "crypto";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import WalletService from "../src/services/wallet.service";
import walletTransactionRepository from "../src/repositories/wallet-transaction.repository";
import transactionRepository from "../src/repositories/transaction.repository";
import { withTransaction } from "../src/db/transaction";

const entry = async (userId: string, type: "funding" | "withdrawal", status: "pending" | "successful") => {
    const wallet = await new WalletService().getOrCreateWallet(userId, "NGN");
    return walletTransactionRepository.create({
        wallet: wallet.id, user: userId, type, status, amount: 5000, reference: `T-${crypto.randomUUID()}`,
        balanceBefore: 0, balanceAfter: 0, currency: "NGN",
    } as any);
};

describe("when a wallet entry finished", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { await resetTestDatabase(); await bootstrapLedger(); });

    it("stamps a deposit recorded as successful, and a withdrawal when it turns final, once", async () => {
        const user = await createUser();
        const deposit = await entry(user.id, "funding", "successful");
        expect((deposit as any).completedAt).toBeInstanceOf(Date);

        const withdrawal = await entry(user.id, "withdrawal", "pending");
        expect((withdrawal as any).completedAt).toBeUndefined();
        const done = await walletTransactionRepository.update(withdrawal.id, { status: "successful" });
        const first = (done as any).completedAt as Date;
        expect(first).toBeInstanceOf(Date);

        // The same status again (a repeated webhook) keeps the first time
        await new Promise((r) => setTimeout(r, 15));
        const again = await walletTransactionRepository.update(withdrawal.id, { status: "successful", failureReason: undefined });
        expect(((again as any).completedAt as Date).getTime()).toBe(first.getTime());

        // A reversal afterwards takes its own time
        const reversed = await withTransaction((tx) => walletTransactionRepository.claim(withdrawal.id, ["reversed"], { status: "reversed" }, tx));
        expect(((reversed as any).completedAt as Date).getTime()).toBeGreaterThan(first.getTime());
    });

    it("shows initiated and completed or failed times in the admin's list", async () => {
        const user = await createUser();
        await entry(user.id, "funding", "successful");
        const w = await entry(user.id, "withdrawal", "pending");
        await walletTransactionRepository.update(w.id, { status: "failed" });

        const rows: any[] = (await transactionRepository.paginateHistory({}, { page: 1, limit: 10 })).data as any[];
        const deposit = rows.find((r) => r.detailType === "funding");
        const withdrawal = rows.find((r) => r.detailType === "withdrawal");
        expect(deposit.createdAt).toBeInstanceOf(Date);
        expect(deposit.completedAt).toBeInstanceOf(Date);
        expect(withdrawal.failedAt).toBeInstanceOf(Date);
        expect(withdrawal.completedAt).toBeUndefined();
    });
});
