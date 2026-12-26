import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => [] as string[]);
vi.mock("../src/utils/email.utils", () => ({
    default: class {
        sendNotificationEmail = vi.fn(async (to: string) => { sent.push(to); });
    },
}));

import { eq, sql } from "drizzle-orm";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { marketingCampaigns, marketingSends, marketingSequenceSteps, users } from "../src/db/schema";
import marketingService from "../src/services/marketing.service";
import { ROLE_MAP } from "../src/common/constant";

const admin = { id: "" };
const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600_000);

describe("Marketing: scheduled campaigns, sign-up sequence, twice a week", () => {
    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        admin.id = (await createUser({ role: ROLE_MAP.ADMIN as any })).id;
    });
    afterAll(stopTestDatabase);

    it("holds a scheduled campaign until it's due, then sends it once", async () => {
        const customer = await createUser();
        const c = await marketingService.send(admin, { title: "Hello there", body: "News for you", segment: "everyone", channels: ["inapp"], scheduledFor: new Date(Date.now() + 3600_000).toISOString() });
        expect(c.status).toBe("scheduled");
        expect(await marketingService.sendDue()).toBe(0);
        await exec().update(marketingCampaigns).set({ scheduledFor: new Date(Date.now() - 1000) }).where(eq(marketingCampaigns.id, c.id));
        expect(await marketingService.sendDue()).toBe(1);
        expect(await marketingService.sendDue()).toBe(0);
        const [done] = await exec().select().from(marketingCampaigns).where(eq(marketingCampaigns.id, c.id));
        expect(done.status).toBe("sent");
        const got = await exec().select().from(marketingSends).where(eq(marketingSends.userId, customer.id));
        expect(got.map((g) => g.campaignId)).toContain(c.id);
        await expect(marketingService.cancelScheduled(c.id)).rejects.toThrow();
    });

    it("sends a step to those due after it was made, once, and never backdates", async () => {
        const step = await marketingService.addStep(admin, { title: "Day 2 hello", body: "How is it going?", delayDays: 2, channels: ["email"] });
        await exec().update(marketingSequenceSteps).set({ createdAt: daysAgo(5) }).where(eq(marketingSequenceSteps.id, step.id));
        const due = await createUser();
        const tooNew = await createUser();
        const tooOld = await createUser();
        await exec().update(users).set({ createdAt: daysAgo(3) }).where(eq(users.id, due.id));
        await exec().update(users).set({ createdAt: daysAgo(1) }).where(eq(users.id, tooNew.id));
        await exec().update(users).set({ createdAt: daysAgo(30) }).where(eq(users.id, tooOld.id));
        sent.length = 0;
        await marketingService.runSequence();
        await marketingService.runSequence();
        await new Promise((r) => setTimeout(r, 50));
        const rows = await exec().select().from(marketingSends).where(eq(marketingSends.stepId, step.id));
        expect(rows.map((r) => r.userId)).toEqual([due.id]);
        expect(sent).toEqual([due.email]);
    });

    it("counts who heard from us twice in the last week", async () => {
        const cov = await marketingService.coverage();
        expect(cov.customers).toBeGreaterThan(0);
        expect(cov.heardNone + cov.heardOnce + cov.heardTwiceOrMore).toBe(cov.customers);
        expect(cov.nextWeekOnTrack).toBe(false);
        const [{ n }] = (await exec().execute(sql`select count(*)::int as n from marketing_sends`) as any).rows;
        expect(n).toBeGreaterThan(0);
    });
});
