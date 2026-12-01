import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Codes are emailed: capture them instead of sending
const sent: Array<{ to: string; data: any }> = [];
vi.mock("../src/utils/email.utils", () => ({
    default: class {
        sendNotificationEmail = vi.fn(async (to: string, data: any) => { sent.push({ to, data }); });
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
import { bootstrapLedger, createUser, fundWallet } from "./helpers/fixtures";
import adminActionCodesService from "../src/services/admin-action-codes.service";
import adminUsersService from "../src/services/admin-users.service";
import userRepository from "../src/repositories/user.repository";
import { exec } from "../src/repositories/utils";
import { accounts, auditLogs, users, wallets } from "../src/db/schema";
import { ROLE_MAP } from "../src/common/constant";

/** The 6 digits in the last code emailed */
const lastCode = () => String(sent[sent.length - 1]?.data?.title ?? "").slice(0, 6);

describe("deleting a user, with a code emailed to the admin", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        sent.length = 0;
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("emails a code that works once, only for that admin, action and user", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const other = await createUser({ role: ROLE_MAP.ADMIN as any });
        const target = await createUser();
        const { challengeId, sentTo } = await adminActionCodesService.request(admin, "delete_user", target);
        expect(sentTo).toBe(admin.email);
        const code = lastCode();
        expect(code).toMatch(/^\d{6}$/);
        // Another admin, another action or another user can't use it
        await expect(adminActionCodesService.consume(other.id, "delete_user", target.id, challengeId, code)).rejects.toThrow("expired or was already used");
        await expect(adminActionCodesService.consume(admin.id, "reset_verification", target.id, challengeId, code)).rejects.toThrow("expired or was already used");
        await expect(adminActionCodesService.consume(admin.id, "delete_user", target.id, challengeId, "000001" === code ? "000002" : "000001")).rejects.toThrow("isn't right");
        await adminActionCodesService.consume(admin.id, "delete_user", target.id, challengeId, code);
        await expect(adminActionCodesService.consume(admin.id, "delete_user", target.id, challengeId, code)).rejects.toThrow("expired or was already used");
    });

    it("deletes an empty account completely, keeps the books, and lets the same email sign up again", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const target = await createUser();
        // Money came in and went out again: history exists, the wallet is empty
        await fundWallet(target.id, 5_000);
        await exec().update(wallets).set({ balance: 0 }).where(eq(wallets.user, target.id));
        const ledgerBefore = await exec().select().from(accounts).where(eq(accounts.ownerUser, target.id));

        const result = await adminUsersService.deleteUser(admin.id, target.id);
        expect(result).toMatchObject({ deleted: true, email: target.email });
        expect(await userRepository.findById(target.id)).toBeFalsy();
        expect(await exec().select().from(wallets).where(eq(wallets.user, target.id))).toHaveLength(0);
        // The books still have the accounts, no longer pointing at anyone
        for (const a of ledgerBefore) {
            const [still] = await exec().select().from(accounts).where(eq(accounts.id, a.id));
            expect(still).toBeTruthy();
            expect(still.ownerUser ?? null).toBeNull();
        }
        const [log] = await exec().select().from(auditLogs).where(eq(auditLogs.action, "USER_DELETED"));
        expect(log).toMatchObject({ userId: admin.id });
        // Same email again
        await expect(createUser({ email: target.email })).resolves.toBeTruthy();
    });

    it("refuses while the user holds money, for admins, and for yourself", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const rich = await createUser();
        await fundWallet(rich.id, 1_000);
        await expect(adminUsersService.deleteUser(admin.id, rich.id)).rejects.toThrow("still holds NGN 1,000");
        const otherAdmin = await createUser({ role: ROLE_MAP.ADMIN as any });
        await expect(adminUsersService.deleteUser(admin.id, otherAdmin.id)).rejects.toThrow("Admins can't be deleted");
        await expect(adminUsersService.deleteUser(admin.id, admin.id)).rejects.toThrow("your own account");
        expect(await exec().select().from(users).where(eq(users.id, rich.id))).toHaveLength(1);
    });
});
