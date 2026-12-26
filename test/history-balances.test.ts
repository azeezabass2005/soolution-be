import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { transactions, walletTransactions, wallets } from "../src/db/schema";
import transactionRepository from "../src/repositories/transaction.repository";

describe("History: wallet balance before and after", () => {
    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
    });
    afterAll(stopTestDatabase);

    it("gives a send its debit and refund, and a deposit its own balances", async () => {
        const user = await createUser();
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, user.id));
        const [send] = await exec().insert(transactions).values({
            user: user.id, reference: `T-${Math.random().toString(36).slice(2)}`, amount: 50, currency: "KES", fromCurrency: "NGN",
            detailType: "yellowcard" as any, status: "failed" as any,
        }).returning();
        const entry = (type: string, before: number, after: number, transactionId?: string, status = "successful") => exec().insert(walletTransactions).values({
            wallet: wallet.id, user: user.id, type: type as any, status: status as any, amount: Math.abs(after - before),
            reference: `W-${Math.random().toString(36).slice(2)}`, balanceBefore: before, balanceAfter: after, currency: "NGN",
            ...(transactionId ? { transactionId } : {}),
        });
        await entry("funding", 0, 1000);
        await entry("transfer", 1000, 400, send.id);
        await entry("reversal", 400, 1000, send.id);
        await entry("transfer", 1000, 900, send.id, "failed"); // never moved money: left out

        const page = await transactionRepository.paginateHistory({ user: user.id }, { page: 1, limit: 10 });
        const sendRow: any = page.data.find((r: any) => r.id === send.id);
        expect(sendRow.walletBalances.map((m: any) => [m.type, m.before, m.after])).toEqual([["transfer", 1000, 400], ["reversal", 400, 1000]]);
        const deposit: any = page.data.find((r: any) => r.isFunding);
        expect(deposit.details).toMatchObject({ balanceBefore: 0, balanceAfter: 1000 });
    });
});
