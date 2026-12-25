import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// No real emails or WhatsApp messages from these tests (they'd wait on the network)
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendNotification = vi.fn(async () => undefined);
        notifyAdmins = vi.fn(async () => undefined);
        emailService = { sendNotificationEmail: vi.fn(async () => undefined) };
    },
}));
import { readFileSync } from "node:fs";
import { ROLE_MAP } from "../src/common/constant";
import { sql } from "drizzle-orm";
import tierUpgradeService from "../src/services/tier-upgrade.service";
import transactionLimitService from "../src/services/transaction-limit.service";
import platformSettingsService from "../src/services/platform-settings.service";
import userRepository from "../src/repositories/user.repository";
import { exec } from "../src/repositories/utils";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";

describe("individual tiers and upgrade requests", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("has the new limits: Tier 2 ₦10m, Tier 3 ₦15m, Business ₦150m, Institution unlimited", async () => {
        expect(await platformSettingsService.getTierDailyLimits()).toEqual({ 0: 0, 1: 5_000_000, 2: 10_000_000, 3: 15_000_000, 4: 150_000_000, 5: null });
    });

    it("goes Tier 1 → 2 → 3 one request at a time, approved by an admin", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const user = await createUser();

        const first = await tierUpgradeService.request(user.id, { reason: "Paying suppliers", socialHandle: "@ada", website: undefined });
        expect(first).toMatchObject({ fromTier: 1, toTier: 2, status: "pending", socialHandle: "@ada" });
        await expect(tierUpgradeService.request(user.id, {})).rejects.toMatchObject({ message: expect.stringContaining("already") });

        await tierUpgradeService.decide(first.id, "approve", undefined, admin.id);
        expect((await userRepository.findById(user.id))!.tier).toBe(2);
        await expect(tierUpgradeService.decide(first.id, "approve", undefined, admin.id)).rejects.toMatchObject({ message: expect.stringContaining("already been handled") });

        const second = await tierUpgradeService.request(user.id, {});
        expect(second).toMatchObject({ fromTier: 2, toTier: 3 });
        await tierUpgradeService.decide(second.id, "approve", "ok", admin.id);
        expect((await transactionLimitService.getStatus(user.id))).toMatchObject({ tier: 3, limitNgn: 15_000_000 });

        await expect(tierUpgradeService.request(user.id, {})).rejects.toMatchObject({ message: expect.stringContaining("apply as a business") });
    });

    it("declines, withdraws, and doesn't let unverified or business accounts ask", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const user = await createUser();
        const request = await tierUpgradeService.request(user.id, {});
        await tierUpgradeService.decide(request.id, "reject", "Not enough history", admin.id);
        expect((await userRepository.findById(user.id))!.tier).toBe(1);

        await tierUpgradeService.request(user.id, {});
        await tierUpgradeService.withdraw(user.id);
        expect((await tierUpgradeService.mine(user.id))!.status).toBe("withdrawn");

        const unverified = await createUser({ tier: 0, identityStatus: "unverified" } as any);
        await expect(tierUpgradeService.request(unverified.id, {})).rejects.toBeTruthy();
        const business = await createUser({ tier: 4 } as any);
        await expect(tierUpgradeService.request(business.id, {})).rejects.toMatchObject({ message: expect.stringContaining("individual") });
    });

    it("won't approve over a tier that changed since the request", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const user = await createUser();
        const request = await tierUpgradeService.request(user.id, {});
        await userRepository.setTier(user.id, 3, { reason: "admin", by: admin.id });
        await expect(tierUpgradeService.decide(request.id, "approve", undefined, admin.id)).rejects.toMatchObject({ message: expect.stringContaining("Tier 3") });
        expect((await tierUpgradeService.mine(user.id))!.status).toBe("pending");
    });

    it("revokes back to the tier before the latest upgrade", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const user = await createUser();
        await userRepository.setTier(user.id, 1, { reason: "BVN verified" });
        await userRepository.setTier(user.id, 2, { reason: "approved", by: admin.id });
        await userRepository.setTier(user.id, 4, { reason: "KYB approved", by: admin.id });
        expect(await tierUpgradeService.revoke(user.id, "Documents expired", admin.id)).toBe(2);
        expect(await tierUpgradeService.revoke(user.id, "Mistake", admin.id)).toBe(1);
        await expect(tierUpgradeService.revoke(user.id, "again", admin.id)).rejects.toBeTruthy();
    });

    it("a revoked business upgrade takes away the business daily limit too", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const user = await createUser();
        await userRepository.setTier(user.id, 1, { reason: "BVN verified" });
        await userRepository.setTier(user.id, 4, { reason: "KYB approved", by: admin.id });
        // Like the old Tier 2 accounts the migration kept on ₦100m
        await userRepository.update(user.id, { dailyLimitOverrideNgn: 100_000_000 } as any);
        expect(await tierUpgradeService.revoke(user.id, "Not a business", admin.id)).toBe(1);
        expect((await userRepository.findById(user.id))?.dailyLimitOverrideNgn ?? null).toBeNull();
        // Moving up keeps a limit an admin set
        await userRepository.update(user.id, { dailyLimitOverrideNgn: 7_000_000 } as any);
        await userRepository.setTier(user.id, 2, { reason: "approved", by: admin.id });
        expect((await userRepository.findById(user.id))?.dailyLimitOverrideNgn).toBe(7_000_000);
    });

    it("migrates old tiers without anyone losing their limit", async () => {
        // Old meaning: 2 = Business (₦150m), 3 = Institution
        const individualOnTwo = await createUser({ tier: 2 } as any);
        const businessOnTwo = await createUser({ tier: 2 } as any);
        const institution = await createUser({ tier: 3 } as any);
        await exec().execute(sql`insert into kyc_applications (user_id, type, tier, status) values
            (${individualOnTwo.id}, 'individual', 2, 'approved'),
            (${businessOnTwo.id}, 'business', 2, 'approved'),
            (${institution.id}, 'business', 3, 'approved')`);
        await exec().execute(sql`insert into user_tier_history (user_id, tier, reason) values (${institution.id}, 3, 'KYB approved')`);
        await platformSettingsService.getSettings();
        await exec().execute(sql`update platform_settings set tier2_daily_limit_ngn = 150000000, business_daily_limit_ngn = 150000000`);

        const file = readFileSync(new URL("../drizzle/0044_tier_redesign.sql", import.meta.url), "utf8");
        const data = file.slice(file.indexOf("-- Tier redesign")).split("--> statement-breakpoint");
        // The application updates already ran on an empty table at migration time; run the data part on this data
        for (const statement of data) await exec().execute(sql.raw(statement));

        const tierOf = async (id: string) => (await userRepository.findById(id))!;
        expect((await tierOf(individualOnTwo.id)).tier).toBe(2);
        expect(Number((await tierOf(individualOnTwo.id)).dailyLimitOverrideNgn)).toBe(150_000_000);
        expect((await tierOf(businessOnTwo.id)).tier).toBe(4);
        expect((await tierOf(businessOnTwo.id)).dailyLimitOverrideNgn ?? null).toBeNull();
        expect((await tierOf(institution.id)).tier).toBe(5);
        const history = await userRepository.listTierHistory(institution.id);
        expect(history[0].tier).toBe(5);
        const apps: any = await exec().execute(sql`select type, tier from kyc_applications order by tier`);
        expect((apps.rows ?? apps).map((r: any) => `${r.type}:${r.tier}`)).toEqual(["individual:2", "business:4", "business:5"]);
        platformSettingsService["bustCache"]?.();
        expect(await platformSettingsService.getTierDailyLimitNgn(2)).toBe(10_000_000);
        expect(await platformSettingsService.getTierDailyLimitNgn(4)).toBe(150_000_000);
    });
});
