import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn(async () => undefined);
        sendNotification = vi.fn(async () => undefined);
        emailService = { sendNotificationEmail: vi.fn(async () => undefined) };
    },
}));

import { exec } from "../src/repositories/utils";
import { transactionDetails, transactions } from "../src/db/schema";
import dashboardService from "../src/services/dashboard.service";
import transactionRepository from "../src/repositories/transaction.repository";
import beneficiaryService from "../src/services/beneficiary.service";
import supportService from "../src/services/support.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { REROUTED_REASON, ROLE_MAP } from "../src/common/constant";

describe("admin corrections", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("splits transactions into success, real failures, pending and others", async () => {
        const user = await createUser();
        const tx = async (status: string, extra: Record<string, unknown> = {}, providerStatus?: string) => {
            const [t] = await exec().insert(transactions).values({
                user: user.id, reference: `T-${Math.random().toString(36).slice(2)}`, amount: 100, currency: "NGN", fromCurrency: "KES",
                detailType: "spotflow" as any, status: status as any, ...extra,
            }).returning();
            if (providerStatus) await exec().insert(transactionDetails).values({ transactionId: t.id, type: "spotflow" as any, providerStatus });
            return t.id;
        };
        await tx("completed");
        await tx("completed");
        await tx("processing");
        const realFailure = await tx("failed", { providerMessage: "Insufficient funds in wallet" });
        await tx("failed", {}, "expired");
        await tx("failed", { providerMessage: "OGateway still INITIATED after 31 minutes: the payer didn't approve the prompt" });
        await tx("failed", { cancelReason: REROUTED_REASON });
        await tx("cancelled");

        const o = await dashboardService.outcomes();
        expect(o.total).toBe(8);
        expect(o.success).toEqual({ count: 2, percent: 25 });
        expect(o.pending).toEqual({ count: 1, percent: 12.5 });
        expect(o.failure).toEqual({ count: 1, percent: 12.5 });
        expect(o.others).toEqual({ count: 4, percent: 50 });

        // Each opens the transactions it counts
        const failures = await transactionRepository.paginateViews({ status: "failure" } as any, { page: 1, limit: 50 });
        expect(failures.data.map((t: any) => t.id)).toEqual([realFailure]);
        const others = await transactionRepository.paginateViews({ status: "others" } as any, { page: 1, limit: 50 });
        expect(others.data).toHaveLength(4);
    });

    it("edits a saved beneficiary, keeping its currency and kind, and refuses turning it into another saved one", async () => {
        const user = await createUser();
        const a = await beneficiaryService.create(user.id, { currency: "KES", kind: "momo", momoNetwork: "Mpesa", momoNumber: "+254712345678", momoName: "Wanjiku" });
        const b = await beneficiaryService.create(user.id, { currency: "KES", kind: "momo", momoNetwork: "Mpesa", momoNumber: "+254700000001", momoName: "Otieno" });
        const edited = await beneficiaryService.update(user.id, a.id, { kind: "bank", currency: "GHS", momoNetwork: "Airtel Kenya", momoNumber: "+254733333333", momoName: "Wanjiku Kamau", nickname: "Mum" });
        expect(edited).toMatchObject({ id: a.id, currency: "KES", kind: "momo", momoNetwork: "Airtel Kenya", momoNumber: "+254733333333", momoName: "Wanjiku Kamau", nickname: "Mum" });
        await expect(beneficiaryService.update(user.id, a.id, { momoNetwork: "Mpesa", momoNumber: "+254700000001", momoName: "X" })).rejects.toMatchObject({ message: "You've already saved this beneficiary." });
        // Someone else's: not found
        const other = await createUser();
        await expect(beneficiaryService.update(other.id, b.id, { momoNetwork: "Mpesa", momoNumber: "+254711111111", momoName: "Y" })).rejects.toBeTruthy();
    });

    it("shows the team which admin replied, and never the customer", async () => {
        const user = await createUser();
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any, email: "agent.one@tests.solutionpay.co" } as any);
        const ticket: any = await supportService.open(user.id, { kind: "support", subject: "Help", body: "My payment is stuck" });
        const team: any = await supportService.replyAsTeam(["support"], admin.id, ticket.id, "Looking into it");
        const reply = team.messages.find((m: any) => m.fromTeam);
        expect(reply.by).toMatchObject({ email: "agent.one@tests.solutionpay.co" });
        const mine: any = await supportService.getMine(user.id, ticket.id);
        expect(mine.messages.find((m: any) => m.fromTeam).by).toBeUndefined();
    });
});
