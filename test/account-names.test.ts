import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/ogateway.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/ogateway.service")>();
    return { ...actual, default: { accountName: vi.fn(async () => ({ accountName: "KOFI  MENSAH" })) } };
});

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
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
