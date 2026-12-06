import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/ogateway.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/ogateway.service")>();
    return { ...actual, default: { accountName: vi.fn(async () => ({ accountName: "KOFI  MENSAH" })) } };
});

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { eq } from "drizzle-orm";
import { exec } from "../src/repositories/utils";
import { transactionDetails, transactions } from "../src/db/schema";
import accountNamesService, { normalizeAccountNumber } from "../src/services/account-names.service";
import ogatewayService from "../src/services/ogateway.service";

const og = ogatewayService as unknown as Record<string, ReturnType<typeof vi.fn>>;

const payment = async (userId: string, status: string, detail: Record<string, unknown>) => {
    const [t] = await exec().insert(transactions).values({
        user: userId, reference: `T-${Math.random().toString(36).slice(2)}`, amount: 1000, currency: "KES", fromCurrency: "NGN",
        detailType: "yellowcard" as any, status: status as any,
    }).returning();
    await exec().insert(transactionDetails).values({ transactionId: t.id, type: "yellowcard" as any, ...detail } as any);
    return t.id;
};

describe("names on accounts", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { vi.clearAllMocks(); await resetTestDatabase(); await bootstrapLedger(); });

    it("stores numbers one way however they're typed", () => {
        expect(normalizeAccountNumber("KES", "momo", "0712 345 678")).toBe("254712345678");
        expect(normalizeAccountNumber("KES", "momo", "+254712345678")).toBe("254712345678");
        expect(normalizeAccountNumber("XOF", "momo", "0700000000", "CI")).toBe("2250700000000");
        expect(normalizeAccountNumber("XOF", "momo", "+225 07 00 00 00 00", "CI")).toBe("2250700000000");
    });

    it("learns a name from a completed payment only, and finds it again however the number is typed", async () => {
        const user = await createUser();
        const failed = await payment(user.id, "failed", { institutionType: "momo", accountName: "Wrong Name", accountNumber: "+254700000001", country: "KE" });
        await accountNamesService.learnFromTransaction(failed);
        expect(await accountNamesService.lookup({ currency: "KES", number: "0700000001" })).toBeNull();

        const done = await payment(user.id, "completed", { institutionType: "momo", accountName: "Wanjiku  Kamau", accountNumber: "+254700000001", momoNetwork: "Mpesa", country: "KE" });
        await accountNamesService.learnFromTransaction(done);
        expect(await accountNamesService.lookup({ currency: "KES", number: "0700000001" })).toEqual({ accountName: "Wanjiku Kamau", source: "history" });
        expect(await accountNamesService.lookup({ currency: "KES", number: "+254 700 000 001" })).toEqual({ accountName: "Wanjiku Kamau", source: "history" });
    });

    it("asks OGateway for a Ghana wallet it hasn't seen", async () => {
        expect(await accountNamesService.lookup({ currency: "GHS", number: "0244123456", network: "MTN Mobile Money" })).toEqual({ accountName: "KOFI MENSAH", source: "provider" });
        expect(og.accountName).toHaveBeenCalledWith({ currency: "GHS", accountCode: "MTN", accountNumber: "233244123456" });
        // Not for currencies it doesn't name
        expect(await accountNamesService.lookup({ currency: "KES", number: "0711111111", network: "Mpesa" })).toBeNull();
    });
});

describe("names typed for a number (any currency)", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => { vi.clearAllMocks(); await resetTestDatabase(); await bootstrapLedger(); });

    it("remembers a typed name for the next time, and a completed payment's name always wins", async () => {
        await accountNamesService.remember({ currency: "XOF", kind: "momo", number: "0700000002", name: "Awa  Koné", country: "CI" });
        expect(await accountNamesService.lookup({ currency: "XOF", number: "+225 07 00 00 00 02", country: "CI" })).toEqual({ accountName: "Awa Koné", source: "history" });

        // A completed payment confirms a different spelling
        const user = await createUser();
        const done = await payment(user.id, "completed", { institutionType: "momo", accountName: "Awa Kone Traore", accountNumber: "+2250700000002", country: "CI" });
        await exec().update(transactions).set({ currency: "XOF" }).where(eq(transactions.id, done));
        await accountNamesService.learnFromTransaction(done);
        expect((await accountNamesService.lookup({ currency: "XOF", number: "0700000002", country: "CI" }))?.accountName).toBe("Awa Kone Traore");

        // Someone typing another name later doesn't replace the confirmed one
        await accountNamesService.remember({ currency: "XOF", kind: "momo", number: "0700000002", name: "Somebody Else", country: "CI" });
        expect((await accountNamesService.lookup({ currency: "XOF", number: "0700000002", country: "CI" }))?.accountName).toBe("Awa Kone Traore");
    });

    it("remembers bank accounts too, and what was typed on a payment that's still going", async () => {
        const user = await createUser();
        const going = await payment(user.id, "processing", { institutionType: "bank", accountName: "Zola Holdings", accountNumber: "620012345678", bankName: "FNB" });
        await exec().update(transactions).set({ currency: "ZAR" }).where(eq(transactions.id, going));
        await accountNamesService.learnFromTransaction(going, { confirmed: false });
        expect(await accountNamesService.lookup({ currency: "ZAR", kind: "bank", number: "620012345678" })).toEqual({ accountName: "Zola Holdings", source: "history" });
        // Not from one that failed
        const failed = await payment(user.id, "failed", { institutionType: "bank", accountName: "Wrong", accountNumber: "620099999999", bankName: "FNB" });
        await exec().update(transactions).set({ currency: "ZAR" }).where(eq(transactions.id, failed));
        await accountNamesService.learnFromTransaction(failed, { confirmed: false });
        expect(await accountNamesService.lookup({ currency: "ZAR", kind: "bank", number: "620099999999" })).toBeNull();
    });
});
