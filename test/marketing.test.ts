import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const emails: Array<{ to: string; data: any }> = [];
vi.mock("../src/utils/email.utils", () => ({
    default: class {
        sendNotificationEmail = vi.fn(async (to: string, data: any) => { emails.push({ to, data }); });
        verifyConnection = vi.fn(async () => true);
    },
}));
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
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import marketingService, { unsubscribeTokenFor } from "../src/services/marketing.service";
import inboxService from "../src/services/inbox.service";
import { exec } from "../src/repositories/utils";
import { outreachLogs, users, walletTransactions, wallets } from "../src/db/schema";
import { ROLE_MAP } from "../src/common/constant";

const deposit = async (userId: string, at = new Date()) => {
    const [wallet] = await exec().select().from(wallets).where(eq(wallets.user, userId));
    await exec().insert(walletTransactions).values({
        wallet: wallet.id, user: userId, type: "funding", status: "successful", amount: 5_000, currency: "NGN",
        reference: `M-${Math.random().toString(36).slice(2)}`, balanceBefore: 0, balanceAfter: 0, createdAt: at,
    } as any);
};
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("Sales & Marketing", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        emails.length = 0;
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("puts customers in the right groups (staff left out)", async () => {
        const fresh = await createUser({ tier: 0 });
        const verified = await createUser({ tier: 1 });
        const once = await createUser({ tier: 1 });
        await deposit(once.id);
        await createUser({ role: ROLE_MAP.ADMIN as any, tier: 0 });
        const counts = await marketingService.counts();
        expect(counts).toMatchObject({ not_verified: 1, verified_not_transacted: 1, once_recently: 1, everyone: 3 });
        expect((await marketingService.people("not_verified")).map((p) => p.id)).toEqual([fresh.id]);
        expect((await marketingService.people("verified_not_transacted")).map((p) => p.id)).toEqual([verified.id]);
    });

    it("sends a campaign in the app to the group and by email to those who haven't unsubscribed", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const a = await createUser({ tier: 0 });
        const b = await createUser({ tier: 0 });
        await marketingService.unsubscribe(b.id, unsubscribeTokenFor(b.id));
        const campaign = await marketingService.send(admin, { title: "Finish verifying", body: "Two minutes with your BVN and you're ready.", link: "/kyc", segment: "not_verified", channels: ["inapp", "email"] });
        expect(campaign).toMatchObject({ recipients: 2, emailed: 1 });
        expect((await inboxService.list(a.id)).items[0]).toMatchObject({ type: "marketing", title: "Finish verifying" });
        expect((await inboxService.list(b.id)).items[0]).toMatchObject({ type: "marketing" });
        await settle();
        expect(emails.map((e) => e.to)).toEqual([a.email]);
        expect(emails[0].data.message).toContain("/unsubscribe?u=");
        await expect(marketingService.unsubscribe(a.id, "x".repeat(32))).rejects.toThrow("isn't valid");
    });

    it("logs contacts, settles follow-ups, and credits a first transaction within 30 days to the staff member", async () => {
        const staff = await createUser({ role: ROLE_MAP.ADMIN as any });
        const customer = await createUser({ tier: 1 });
        const logged = await marketingService.log(staff.id, { customerId: customer.id, channel: "call", outcome: "no_answer", followUpAt: new Date(Date.now() - 3600_000).toISOString() });
        expect((await marketingService.followUps(staff.id)).map((f) => f.id)).toEqual([logged.id]);
        // Calling again settles the earlier follow-up
        await marketingService.log(staff.id, { customerId: customer.id, channel: "whatsapp", outcome: "interested", note: "Will fund tomorrow" });
        expect(await marketingService.followUps(staff.id)).toHaveLength(0);
        const [first] = await exec().select().from(outreachLogs).where(eq(outreachLogs.id, logged.id));
        expect(first.followUpDoneAt).toBeTruthy();

        await deposit(customer.id, new Date(Date.now() + 60_000));
        const perf = await marketingService.performance(new Date(Date.now() - 86400_000), new Date(Date.now() + 86400_000));
        expect(perf.staff[0]).toMatchObject({ staffId: staff.id, contacts: 2, people: 1, reached: 1, conversions: 1, followUps: 1 });
        expect((await marketingService.history(customer.id))).toHaveLength(2);
        void users;
    });
});
