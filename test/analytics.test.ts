import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = { sendNotificationEmail: vi.fn(), sendWelcomeEmail: vi.fn(), verifyConnection: vi.fn(async () => true) };
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        initializeWhatsApp = vi.fn();
    },
}));

import { eq, sql } from "drizzle-orm";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import analyticsService from "../src/services/analytics.service";
import { exec } from "../src/repositories/utils";
import { walletTransactions, wallets } from "../src/db/schema";
import { ROLE_MAP } from "../src/common/constant";

/** A successful wallet entry for the user */
const entry = async (userId: string, type: "funding" | "transfer" | "withdrawal", amount: number, opts: { received?: boolean } = {}) => {
    const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, userId));
    await exec().insert(walletTransactions).values({
        wallet: wallet.id, user: userId, type, status: "successful", amount, currency: "NGN",
        reference: `A-${Math.random().toString(36).slice(2)}`, balanceBefore: 0, balanceAfter: 0,
        ...(opts.received ? { transactionId: null as any, paystackReference: "x" } : {}),
    });
};

describe("Stats & Analytics", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("counts the funnel: signed up, KYC, transacted once / twice / three times, funded but idle; admins left out", async () => {
        await createUser({ tier: 0 });                         // signed up only
        const kycOnly = await createUser({ tier: 1 });         // verified, never moved money
        const once = await createUser({ tier: 1 });
        const thrice = await createUser({ tier: 1 });
        const idle = await createUser({ tier: 1 });            // funded, never sent or received
        await createUser({ role: ROLE_MAP.ADMIN as any, tier: 1 }); // not counted
        void kycOnly;
        await entry(once.id, "funding", 10_000);
        await entry(once.id, "transfer", 5_000);
        await entry(thrice.id, "funding", 20_000);
        await entry(thrice.id, "transfer", 5_000);
        await entry(thrice.id, "withdrawal", 5_000);
        await entry(idle.id, "funding", 7_000);

        const f = await analyticsService.funnel();
        expect(f).toMatchObject({ signedUp: 5, kyc: 4, transacted: 3, transactedTwice: 2, transactedThrice: 1, fundedNotTransacted: 1 });
        expect(f.transactedOfSignedUp).toBe(60);
        expect(f.transactedOfKyc).toBe(75);
    });

    it("answers every section without failing on an empty or busy history", async () => {
        const u = await createUser({ tier: 1 });
        await entry(u.id, "funding", 10_000);
        const all = await analyticsService.all();
        expect(all.comparisons.day.transactions.current).toBe(1);
        expect(all.comparisons.day.volumeNgn.current).toBe(10_000);
        expect(all.series.daily).toHaveLength(30);
        expect(all.series.monthly).toHaveLength(12);
        expect(all.series.daily.at(-1)).toMatchObject({ signups: 1, transactions: 1, activeUsers: 1 });
        expect(all.health.activeUsers).toEqual({ day: 1, week: 1, month: 1 });
        expect(all.signups.age[0]).toMatchObject({ label: "Unknown" });
        expect(all.health.retention.at(-1)).toMatchObject({ size: 1, months: [100, 0, 0, 0] });
    });

    it("breaks sign-ups down by how they heard about us and their purpose; admins and blanks handled", async () => {
        await createUser({ hearAboutUs: "instagram", purpose: "business" } as any);
        await createUser({ hearAboutUs: "instagram", purpose: "personal" } as any);
        await createUser({ hearAboutUs: "reddit", purpose: "business" } as any);
        await createUser({});
        await createUser({ role: ROLE_MAP.ADMIN as any, hearAboutUs: "reddit", purpose: "travel" } as any);
        const s = await analyticsService.signups();
        expect(s.hearAboutUs).toEqual([
            { label: "instagram", count: 2, share: 50 },
            expect.objectContaining({ count: 1, share: 25 }),
            expect.objectContaining({ count: 1, share: 25 }),
        ]);
        expect(s.hearAboutUs.map((r) => r.label).sort()).toEqual(["Unknown", "instagram", "reddit"]);
        expect(s.purpose.find((r) => r.label === "business")).toMatchObject({ count: 2, share: 50 });
        expect(s.purpose.find((r) => r.label === "travel")).toBeUndefined();
    });

    it("counts how people heard about us between the dates picked", async () => {
        const old = await createUser({ hearAboutUs: "reddit" } as any);
        await exec().execute(sql`update users set created_at = '2026-01-10T12:00:00Z' where id = ${old.id}`);
        await createUser({ hearAboutUs: "ai" } as any);
        const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
        const recent = await analyticsService.sources(today, today);
        expect(recent.hearAboutUs).toEqual([{ label: "ai", count: 1, share: 100 }]);
        const january = await analyticsService.sources("2026-01-01", "2026-01-31");
        expect(january.hearAboutUs).toEqual([{ label: "reddit", count: 1, share: 100 }]);
        expect((await analyticsService.sources()).hearAboutUs).toHaveLength(2);
        await expect(analyticsService.sources("2026-02-01", "2026-01-01")).rejects.toThrow(RangeError);
    });

    it("reports any dates picked: totals, the same stretch before, day by day", async () => {
        const user = await createUser();
        const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, user.id));
        const on = (iso: string, amount: number) => exec().insert(walletTransactions).values({
            wallet: wallet.id, user: user.id, type: "transfer", status: "successful", amount, currency: "NGN",
            reference: `R-${Math.random().toString(36).slice(2)}`, balanceBefore: 0, balanceAfter: 0, createdAt: new Date(`${iso}T10:00:00Z`),
        });
        await on("2026-11-10", 1000);
        await on("2026-11-11", 2000);
        await on("2026-11-11", 500);
        await on("2026-11-08", 700);   // the two days before
        const r = await analyticsService.range("2026-11-10", "2026-11-11");
        expect(r.days).toBe(2);
        expect([r.previousFrom, r.previousTo]).toEqual(["2026-11-08", "2026-11-09"]);
        expect(r.totals.transactions).toEqual({ current: 3, previous: 1, change: 200 });
        expect(r.totals.volumeNgn.current).toBe(3500);
        expect(r.daily.map((d) => [d.label, d.transactions])).toEqual([["2026-11-10", 1], ["2026-11-11", 2]]);
        await expect(analyticsService.range("2026-11-11", "2026-11-10")).rejects.toThrow(RangeError);
        await expect(analyticsService.range("2025-01-01", "2026-11-10")).rejects.toThrow(/a year/);
    });
});
