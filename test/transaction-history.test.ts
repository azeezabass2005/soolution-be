import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = { sendNotificationEmail: vi.fn(), sendWelcomeEmail: vi.fn(), verifyConnection: vi.fn(async () => true) };
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        initializeWhatsApp = vi.fn();
    },
}));

import { eq } from "drizzle-orm";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { paymentLinks, transactionDetails, transactions, walletTransactions, wallets } from "../src/db/schema";
import transactionRepository from "../src/repositories/transaction.repository";

/** The history page: transactions and wallet fundings paged together, newest first */
describe("transaction history with wallet fundings", () => {
    let user: string;
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));

    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        user = (await createUser()).id;
        const other = (await createUser()).id;
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, user));
        const tx = async (minute: number, currency: string, status = "completed", owner = user) => (await exec().insert(transactions).values({
            user: owner, reference: `T${minute}`, amount: 100, currency, fromCurrency: "NGN",
            detailType: "bank" as any, status: status as any, createdAt: at(minute),
        }).returning())[0].id;
        const funding = (minute: number, status: string, transactionId?: string) => exec().insert(walletTransactions).values({
            wallet: wallet.id, user, type: "funding", status: status as any, amount: 5000, fee: 50, customerFee: 75, description: "Bank transfer",
            reference: `W${minute}`, balanceBefore: 0, balanceAfter: 4950, currency: "NGN", createdAt: at(minute),
            ...(transactionId ? { transactionId } : {}),
        });
        await tx(1, "RMB");
        await funding(2, "successful");
        await tx(3, "GHS", "failed");
        await funding(4, "successful", await tx(5, "NGN"));   // a top-up's funding: its transaction is already listed
        await funding(6, "pending");
        await tx(7, "KES");
        await tx(8, "NGN", "completed", other);
    });
    afterAll(stopTestDatabase);

    it("interleaves fundings with transactions by date and pages them together", async () => {
        const first = await transactionRepository.paginateHistory({ user }, { page: 1, limit: 3 });
        const second = await transactionRepository.paginateHistory({ user }, { page: 2, limit: 3 });
        expect(first.data.map((r: any) => r.reference)).toEqual(["T7", "W6", "T5"]);
        expect(second.data.map((r: any) => r.reference)).toEqual(["T3", "W2", "T1"]);
        expect(first.paginator.itemsCount).toBe(6);
        const w2: any = second.data[1];
        expect(w2).toMatchObject({ isFunding: true, detailType: "funding", status: "completed", amount: 5000, currency: "NGN" });
        // The whole fee the person paid (our ₦50 plus the provider's ₦25), not just our share
        expect(w2.details).toMatchObject({ type: "funding", fee: 75, balanceAfter: 4950 });
    });

    it("lists the user's withdrawals to their bank with their sends, and in admins' everyone-list", async () => {
        const owner = (await createUser()).id;
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, owner));
        await exec().insert(walletTransactions).values({
            wallet: wallet.id, user: owner, type: "withdrawal", status: "successful", amount: 20000, fee: 100, currency: "NGN",
            reference: "WD-1", balanceBefore: 50000, balanceAfter: 29900, recipientAccountName: "Ada Obi", recipientBankName: "GTBank", recipientAccountNumber: "0123456789",
            createdAt: at(30),
        });
        await exec().insert(walletTransactions).values({
            wallet: wallet.id, user: owner, type: "withdrawal", status: "reversed", amount: 5000, currency: "NGN",
            reference: "WD-2", balanceBefore: 29900, balanceAfter: 29900, failureReason: "Account not found", createdAt: at(31),
        });
        const mine = await transactionRepository.paginateHistory({ user: owner }, { page: 1, limit: 10 });
        expect(mine.data.map((r: any) => r.reference)).toEqual(["WD-2", "WD-1"]);
        expect(mine.data[1]).toMatchObject({
            isWithdrawal: true, detailType: "withdrawal", status: "completed", amount: 20000,
            details: { type: "withdrawal", accountName: "Ada Obi", bankName: "GTBank", accountNumber: "0123456789", fee: 100 },
        });
        expect(mine.data[0]).toMatchObject({ status: "failed", details: { failureReason: "Account not found" } });
        // The "Completed" filter finds the paid one only
        const done = await transactionRepository.paginateHistory({ user: owner, status: "completed" }, { page: 1, limit: 10 });
        expect(done.data.map((r: any) => r.reference)).toEqual(["WD-1"]);
        const everyone = await transactionRepository.paginateHistory({ createdFrom: at(29), createdTo: at(32) }, { page: 1, limit: 20 });
        expect(everyone.data.map((r: any) => r.reference)).toEqual(["WD-2", "WD-1"]);
        expect(everyone.data[1]).toMatchObject({ isWithdrawal: true, user: { id: owner } });
    });

    it("leaves failed receives out of the user's history but keeps failed sends", async () => {
        const owner = (await createUser()).id;
        const make = async (reference: string, currency: string, fromCurrency: string, status: string, fundingCurrency?: string) => {
            const [t] = await exec().insert(transactions).values({
                user: owner, reference, amount: 100, currency, fromCurrency, detailType: "yellowcard" as any, status: status as any,
            }).returning();
            await exec().insert(transactionDetails).values({ transactionId: t.id, type: "yellowcard" as any, ...(fundingCurrency ? { fundingCurrency } : {}) });
        };
        await make("RECV-FAILED", "NGN", "KES", "failed");
        await make("RECV-DONE", "NGN", "KES", "completed");
        await make("SEND-FAILED", "KES", "NGN", "failed", "NGN");
        const seen = await transactionRepository.paginateHistory({ user: owner, hideFailedReceives: true }, { page: 1, limit: 20 });
        expect(seen.data.map((r: any) => r.reference).sort()).toEqual(["RECV-DONE", "SEND-FAILED"]);
        const admin = await transactionRepository.paginateHistory({ user: owner }, { page: 1, limit: 20 });
        expect(admin.data).toHaveLength(3);
    });

    it("lists everyone's transactions and deposits for admins, each with its owner", async () => {
        const all = await transactionRepository.paginateHistory({ createdFrom: at(0), createdTo: at(59) }, { page: 1, limit: 20 });
        // Every currency (RMB too) and the other user's transaction, plus both standalone deposits
        // ...and the withdrawals to a bank (WD-1, WD-2 from the test above)
        expect(all.data.map((r: any) => r.reference)).toEqual(["WD-2", "WD-1", "T8", "T7", "W6", "T5", "T3", "W2", "T1"]);
        expect(all.paginator.itemsCount).toBe(9);
        const deposit: any = all.data.find((r: any) => r.reference === "W2");
        expect(deposit.user).toMatchObject({ id: user });
        const other: any = all.data[2];
        expect(typeof other.user).toBe("object");
        // A user id that isn't one gives nothing rather than everyone's
        expect((await transactionRepository.paginateHistory({ user: "nope" }, { page: 1, limit: 5 })).data).toHaveLength(0);
    });

    it("applies the status filter and search to fundings too", async () => {
        const done = await transactionRepository.paginateHistory({ user, status: "completed" }, { page: 1, limit: 20 });
        expect(done.data.map((r: any) => r.reference)).toEqual(["T7", "T5", "W2", "T1"]);
        const waiting = await transactionRepository.paginateHistory({ user, status: "in_progress" }, { page: 1, limit: 20 });
        expect(waiting.data.map((r: any) => r.reference)).toEqual(["W6"]);
        const found = await transactionRepository.paginateHistory({ user, search: "w2" }, { page: 1, limit: 20 });
        expect(found.data.map((r: any) => r.reference)).toEqual(["W2"]);
    });

    it("filters by type (sends, payment links, Ghana account, top-ups, other receives, deposits, withdrawals) and by currency", async () => {
        const owner = (await createUser()).id;
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, owner));
        const [link] = await exec().insert(paymentLinks).values({ user: owner, slug: `pl-${owner.slice(0, 8)}`, currency: "XOF", title: "Shop" } as any).returning();
        const add = async (reference: string, values: Record<string, unknown>, detail: Record<string, unknown> = {}) => {
            const [t] = await exec().insert(transactions).values({ user: owner, reference, amount: 100, status: "completed", createdAt: at(40), ...values } as any).returning();
            await exec().insert(transactionDetails).values({ transactionId: t.id, type: (values.detailType ?? "bank") as any, ...detail } as any);
        };
        await add("SEND", { currency: "KES", fromCurrency: "NGN", detailType: "ogateway" }, { fundingCurrency: "NGN" });
        await add("LINK", { currency: "NGN", fromCurrency: "XOF", detailType: "fincra", paymentLink: link.id });
        await add("GHA", { currency: "NGN", fromCurrency: "GHS", detailType: "spotflow" }, { providerReference: "SFA:abc" });
        await add("TOPUP", { currency: "NGN", fromCurrency: "GHS", detailType: "fincra", purpose: "top_up" });
        await add("RECV", { currency: "NGN", fromCurrency: "KES", detailType: "ogateway" });
        await exec().insert(walletTransactions).values([
            { wallet: wallet.id, user: owner, type: "funding", status: "successful", amount: 1000, currency: "NGN", reference: `DEP-${owner}`, balanceBefore: 0, balanceAfter: 1000, createdAt: at(41) },
            { wallet: wallet.id, user: owner, type: "withdrawal", status: "pending", amount: 500, currency: "NGN", reference: `WDR-${owner}`, balanceBefore: 1000, balanceAfter: 500, createdAt: at(42) },
        ] as any);

        const refs = async (extra: Record<string, unknown>) =>
            (await transactionRepository.paginateHistory({ user: owner, ...extra } as any, { page: 1, limit: 20 })).data.map((r: any) => r.reference).sort();
        expect(await refs({ kind: "send" })).toEqual(["SEND"]);
        expect(await refs({ kind: "payment_link" })).toEqual(["LINK"]);
        expect(await refs({ kind: "ghana_account" })).toEqual(["GHA"]);
        expect(await refs({ kind: "top_up" })).toEqual(["TOPUP"]);
        expect(await refs({ kind: "other_receive" })).toEqual(["RECV"]);
        expect(await refs({ kind: "receive" })).toEqual([`DEP-${owner}`, "GHA", "LINK", "RECV", "TOPUP"].sort());
        expect(await refs({ kind: "deposit" })).toEqual([`DEP-${owner}`]);
        expect(await refs({ kind: "withdrawal" })).toEqual([`WDR-${owner}`]);
        // Combined with status: in-progress withdrawals only
        expect(await refs({ kind: "withdrawal", status: "in_progress" })).toEqual([`WDR-${owner}`]);
        expect(await refs({ kind: "ghana_account", status: "in_progress" })).toEqual([]);
        // Currency, on either side; wallet entries by their wallet's currency
        expect(await refs({ anyCurrency: "GHS" })).toEqual(["GHA", "TOPUP"]);
        expect(await refs({ anyCurrency: "KES", kind: "send" })).toEqual(["SEND"]);
        expect((await refs({ anyCurrency: "NGN" })).length).toBe(7);
    });
});
