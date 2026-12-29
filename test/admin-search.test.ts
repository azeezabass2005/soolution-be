import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { transactionDetails, transactions, walletTransactions, wallets } from "../src/db/schema";
import transactionRepository from "../src/repositories/transaction.repository";
import userRepository from "../src/repositories/user.repository";

describe("Admin search and the full user list", () => {
    let userId = "";
    let txRef = "";
    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        const user = await createUser({ firstName: "Grace", lastName: "Hopper", phoneNumber: "+2348031234567" } as any);
        userId = user.id;
        txRef = `SP_TX_${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
        const [tx] = await exec().insert(transactions).values({
            user: user.id, reference: txRef, amount: 5000.5, currency: "KES", fromCurrency: "NGN", detailType: "yellowcard" as any, status: "completed" as any,
        }).returning();
        await exec().insert(transactionDetails).values({ transactionId: tx.id, type: "yellowcard" as any, accountName: "Jomo Kenyatta", momoNumber: "254712345678" } as any);
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, user.id));
        await exec().insert(walletTransactions).values({
            wallet: wallet.id, user: user.id, type: "withdrawal", status: "successful", amount: 777, reference: "WD-SEARCH-1",
            balanceBefore: 1000, balanceAfter: 223, currency: "NGN", recipientAccountName: "Grace Bank Account", recipientAccountNumber: "0123456789",
        } as any);
    });
    afterAll(stopTestDatabase);

    const find = async (search: string) => (await transactionRepository.paginateHistory({ search }, { page: 1, limit: 50 })).data.map((r: any) => r.reference);

    it("finds a transaction by reference, customer, recipient, phone and amount", async () => {
        expect(await find(txRef.slice(-6).toLowerCase())).toContain(txRef);
        expect(await find("hopper grace")).toContain(txRef);
        expect(await find("Jomo")).toContain(txRef);
        expect(await find("0712345678")).toContain(txRef);
        expect(await find("08031234567")).toContain(txRef);
        expect(await find("5,000")).toContain(txRef);
        expect(await find("5000.50")).toContain(txRef);
        expect(await find("5000.40")).not.toContain(txRef);
    });

    it("finds a withdrawal by customer, account and amount", async () => {
        expect(await find("Grace Hopper")).toContain("WD-SEARCH-1");
        expect(await find("0123456789")).toContain("WD-SEARCH-1");
        expect(await find("777")).toContain("WD-SEARCH-1");
    });

    it("lists every user, not just the newest 300", async () => {
        for (let i = 0; i < 305; i++) await userRepository.create({ email: `bulk-${i}-${Math.random()}@tests.solutionpay.co`, password: "x", firstName: "B", lastName: "U" } as any);
        const all = await userRepository.listAll();
        expect(all.length).toBeGreaterThan(305);
        expect(all.some((u) => u.id === userId)).toBe(true);
    });
});
