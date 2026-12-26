import crypto from "crypto";
import { and, desc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { marketingCampaigns, marketingSends, marketingSequenceSteps, outreachLogs, users } from "../db/schema";
import { exec, isUuid } from "../repositories/utils";
import { ROLE_MAP } from "../common/constant";
import config from "../config/env.config";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import EmailService from "../utils/email.utils";
import inboxService from "./inbox.service";
import { EVENTS } from "./analytics.service";
import logger from "../utils/logger.utils";

/**
 * Sales & Marketing: groups of customers to reach, campaigns to them (in the
 * app and by email), a log of every call / WhatsApp / email with its outcome
 * and follow-up, and each staff member's results.
 */

export const SEGMENTS = {
    not_verified: "Signed up, not verified",
    verified_not_transacted: "Verified, never transacted",
    once_recently: "Transacted once, in the last 2 months",
    frequent: "Frequent (5+ in the last 30 days)",
    at_risk: "At risk (quiet 30–120 days)",
    everyone: "Everyone",
} as const;
export type Segment = keyof typeof SEGMENTS;

export const OUTCOMES = ["reached", "no_answer", "wrong_number", "not_interested", "interested", "feedback"] as const;
export const CHANNELS = ["call", "whatsapp", "email", "note"] as const;

const ADMIN = ROLE_MAP.ADMIN;
type Row = Record<string, any>;
const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> => {
    const result: any = await exec().execute(query);
    return (result.rows ?? result) as Row[];
};

/** Which customers are in a group (SQL over users `u` and their activity `a`) */
const segmentWhere = (segment: Segment) => {
    switch (segment) {
        case "not_verified": return sql`u.tier < 1`;
        case "verified_not_transacted": return sql`u.tier >= 1 and coalesce(a.events, 0) = 0`;
        case "once_recently": return sql`a.events = 1 and a.last_event >= now() - interval '60 days'`;
        case "frequent": return sql`a.recent_events >= 5`;
        case "at_risk": return sql`a.last_event < now() - interval '30 days' and a.last_event >= now() - interval '120 days'`;
        default: return sql`true`;
    }
};

const unsubscribeToken = (userId: string) => crypto.createHmac("sha256", config.JWT_SECRET).update(`unsubscribe:${userId}`).digest("hex").slice(0, 32);

class MarketingService {
    private email = new EmailService();

    private base(segment: Segment) {
        return sql`
            with ev as (${EVENTS}),
            a as (
                select user_id, count(*) as events, max(created_at) as last_event,
                    count(*) filter (where created_at >= now() - interval '30 days') as recent_events
                from ev group by user_id
            )
            select u.id, u.first_name, u.last_name, u.email, u.phone_number, u.whatsapp_number, u.created_at, u.tier, u.marketing_opt_out_at,
                coalesce(a.events, 0) as events, a.last_event
            from users u left join a on a.user_id = u.id
            where u.role <> ${ADMIN} and u.status = 'active' and ${segmentWhere(segment)}
        `;
    }

    async counts() {
        const out: Record<string, number> = {};
        for (const key of Object.keys(SEGMENTS) as Segment[]) {
            const [r] = await rows(sql`select count(*) as n from (${this.base(key)}) s`);
            out[key] = Number(r?.n ?? 0);
        }
        return out;
    }

    /** The people in a group, with the last time someone from the team reached out and any follow-up due */
    async people(segment: Segment, limit = 2000) {
        const list = await rows(sql`
            select s.*, lc.channel as last_channel, lc.outcome as last_outcome, lc.created_at as last_contact_at,
                trim(coalesce(st.first_name, '') || ' ' || coalesce(st.last_name, '')) as last_contact_by,
                (select min(o.follow_up_at) from outreach_logs o where o.customer_id = s.id and o.follow_up_at is not null and o.follow_up_done_at is null) as next_follow_up
            from (${this.base(segment)}) s
            left join lateral (select * from outreach_logs o where o.customer_id = s.id order by o.created_at desc limit 1) lc on true
            left join users st on st.id = lc.staff_id
            order by lc.created_at asc nulls first, s.created_at desc
            limit ${Math.min(Math.max(limit, 1), 2000)}
        `);
        return list.map((r) => ({
            id: String(r.id),
            name: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim(),
            email: String(r.email),
            phone: r.phone_number ? String(r.phone_number) : null,
            whatsapp: r.whatsapp_number ? String(r.whatsapp_number) : r.phone_number ? String(r.phone_number) : null,
            signedUpAt: r.created_at,
            verified: Number(r.tier) >= 1,
            transactions: Number(r.events) || 0,
            lastTransactionAt: r.last_event ?? null,
            optedOut: !!r.marketing_opt_out_at,
            lastContact: r.last_contact_at ? { channel: r.last_channel, outcome: r.last_outcome, at: r.last_contact_at, by: r.last_contact_by || null } : null,
            nextFollowUpAt: r.next_follow_up ?? null,
        }));
    }

    /** Checks a message an admin wrote (a campaign or a sequence step) */
    private message(input: { title?: unknown; body?: unknown; link?: unknown; channels?: unknown }) {
        const title = String(input.title ?? "").trim().slice(0, 140);
        const body = String(input.body ?? "").trim().slice(0, 2000);
        const channels = (Array.isArray(input.channels) ? input.channels : []).filter((c): c is "email" | "inapp" => c === "email" || c === "inapp");
        const link = typeof input.link === "string" && input.link.startsWith("/") ? input.link.slice(0, 200) : null;
        if (title.length < 3) throw errorResponseMessage.createError(400, "Give it a title", ErrorSeverity.LOW);
        if (body.length < 3) throw errorResponseMessage.createError(400, "Write the message", ErrorSeverity.LOW);
        if (!channels.length) throw errorResponseMessage.createError(400, "Pick in-app, email or both", ErrorSeverity.LOW);
        return { title, body, link, channels };
    }

    /**
     * Sends a campaign to a group now, or schedules it (scheduledFor, at least
     * a few minutes ahead): in the app to everyone, by email to those who
     * haven't opted out.
     */
    async send(admin: { id: string }, input: { title?: unknown; body?: unknown; link?: unknown; segment?: unknown; channels?: unknown; scheduledFor?: unknown }) {
        const { title, body, link, channels } = this.message(input);
        const segment = String(input.segment ?? "") as Segment;
        if (!(segment in SEGMENTS)) throw errorResponseMessage.createError(400, "Pick who it goes to", ErrorSeverity.LOW);

        if (input.scheduledFor) {
            const when = new Date(String(input.scheduledFor));
            if (isNaN(when.getTime())) throw errorResponseMessage.createError(400, "Pick when it goes out", ErrorSeverity.LOW);
            if (when.getTime() < Date.now() + 60_000) throw errorResponseMessage.createError(400, "Pick a time in the future", ErrorSeverity.LOW);
            if (when.getTime() > Date.now() + 180 * 24 * 3600_000) throw errorResponseMessage.createError(400, "Pick a time within 6 months", ErrorSeverity.LOW);
            const [campaign] = await exec().insert(marketingCampaigns).values({
                title, body, link, segment, channels, sentBy: admin.id, status: "scheduled", scheduledFor: when,
            }).returning();
            logger.info("Campaign scheduled", { campaignId: campaign.id, segment, channels, scheduledFor: when, by: admin.id });
            return campaign;
        }

        const [campaign] = await exec().insert(marketingCampaigns).values({
            title, body, link, segment, channels, sentBy: admin.id, status: "sending",
        }).returning();
        return this.deliverCampaign(campaign);
    }

    /** Sends a campaign that's been claimed (status sending) to its group and marks it sent */
    private async deliverCampaign(campaign: typeof marketingCampaigns.$inferSelect) {
        const people = await rows(sql`select id, email, first_name, marketing_opt_out_at from (${this.base(campaign.segment as Segment)}) s`);
        const emailed = await this.deliver(people, campaign, { campaignId: campaign.id });
        const [done] = await exec().update(marketingCampaigns)
            .set({ status: "sent", sentAt: new Date(), recipients: people.length, emailed })
            .where(eq(marketingCampaigns.id, campaign.id)).returning();
        logger.info("Campaign sent", { campaignId: campaign.id, segment: campaign.segment, channels: campaign.channels, recipients: people.length });
        return done;
    }

    /**
     * Delivers one message to people: in the app, and by email (in the
     * background, a few at a time, each with its own unsubscribe link) to
     * those who haven't opted out. Records who got it. Returns how many emails
     * are going out.
     */
    private async deliver(
        people: Row[],
        msg: { title: string; body: string; link: string | null; channels: Array<"email" | "inapp"> },
        source: { campaignId?: string; stepId?: string },
    ) {
        if (!people.length) return 0;
        const toEmail = msg.channels.includes("email") ? people.filter((p) => !p.marketing_opt_out_at) : [];
        const emailing = new Set(toEmail.map((p) => String(p.id)));
        await exec().insert(marketingSends).values(people.map((p) => ({ userId: String(p.id), ...source, emailed: emailing.has(String(p.id)) })))
            .onConflictDoNothing();
        if (msg.channels.includes("inapp")) {
            await inboxService.toUsers(people.map((p) => String(p.id)), { type: "marketing", title: msg.title, body: msg.body, link: msg.link ?? undefined, data: source });
        }
        if (toEmail.length) {
            void (async () => {
                let sent = 0;
                for (let i = 0; i < toEmail.length; i += 5) {
                    await Promise.all(toEmail.slice(i, i + 5).map(async (p) => {
                        const unsubscribe = `${config.FRONTEND_URL}/unsubscribe?u=${p.id}&t=${unsubscribeToken(String(p.id))}`;
                        try {
                            await this.email.sendNotificationEmail(String(p.email), {
                                title: msg.title, name: p.first_name || "there",
                                // The unsubscribe line is part of the message, so every template shows it
                                message: `${msg.body}\n\nYou're getting this because you have a SolutionPay account. Don't want updates like this? Unsubscribe: ${unsubscribe}`,
                                ...(msg.link ? { actionUrl: `${config.FRONTEND_URL}${msg.link}`, buttonText: "Open SolutionPay" } : {}),
                                unsubscribeUrl: unsubscribe,
                                type: "marketing",
                            } as any);
                            sent += 1;
                        } catch (error: any) {
                            logger.warn("Marketing email failed", { ...source, error: error?.message });
                        }
                    }));
                }
                logger.info("Marketing emails sent", { ...source, sent, of: toEmail.length });
            })();
        }
        return toEmail.length;
    }

    /** Calls off a scheduled campaign that hasn't gone out */
    async cancelScheduled(id: string) {
        if (!isUuid(id)) throw errorResponseMessage.resourceNotFound("Campaign");
        const [row] = await exec().update(marketingCampaigns).set({ status: "cancelled" })
            .where(and(eq(marketingCampaigns.id, id), eq(marketingCampaigns.status, "scheduled"))).returning();
        if (!row) throw errorResponseMessage.createError(400, "Only a scheduled campaign that hasn't gone out can be cancelled", ErrorSeverity.LOW);
        return row;
    }

    /** Sends the scheduled campaigns that are due (each claimed once, even with several servers) */
    async sendDue() {
        const due = await exec().update(marketingCampaigns).set({ status: "sending" })
            .where(and(eq(marketingCampaigns.status, "scheduled"), lte(marketingCampaigns.scheduledFor, new Date()))).returning();
        for (const campaign of due) {
            try {
                await this.deliverCampaign(campaign);
            } catch (error: any) {
                logger.error("Scheduled campaign failed", { campaignId: campaign.id, error: error?.message });
                await exec().update(marketingCampaigns).set({ status: "scheduled" }).where(eq(marketingCampaigns.id, campaign.id));
            }
        }
        return due.length;
    }

    // ---- Sign-up sequence ----

    async steps() {
        const list = await exec().select().from(marketingSequenceSteps).orderBy(marketingSequenceSteps.delayDays, marketingSequenceSteps.createdAt);
        const counts = await rows(sql`select step_id, count(*) as n from marketing_sends where step_id is not null group by step_id`);
        const sent = new Map(counts.map((r) => [String(r.step_id), Number(r.n)]));
        return list.map((step) => ({ ...step, sent: sent.get(step.id) ?? 0, onlyIfLabel: step.onlyIf ? SEGMENTS[step.onlyIf as Segment] ?? step.onlyIf : null }));
    }

    private stepInput(input: { delayDays?: unknown; onlyIf?: unknown; active?: unknown }) {
        const delayDays = Math.round(Number(input.delayDays));
        if (!Number.isFinite(delayDays) || delayDays < 0 || delayDays > 365) throw errorResponseMessage.createError(400, "Pick how many days after sign-up (0–365)", ErrorSeverity.LOW);
        const onlyIf = input.onlyIf ? String(input.onlyIf) : null;
        if (onlyIf && (!(onlyIf in SEGMENTS) || onlyIf === "everyone")) throw errorResponseMessage.createError(400, "Pick a group, or everyone", ErrorSeverity.LOW);
        return { delayDays, onlyIf, ...(typeof input.active === "boolean" ? { active: input.active } : {}) };
    }

    async addStep(admin: { id: string }, input: Record<string, unknown>) {
        const [row] = await exec().insert(marketingSequenceSteps).values({ ...this.message(input), ...this.stepInput(input), createdBy: admin.id }).returning();
        return row;
    }

    async updateStep(id: string, input: Record<string, unknown>) {
        if (!isUuid(id)) throw errorResponseMessage.resourceNotFound("Step");
        const onlyActive = Object.keys(input).length === 1 && typeof input.active === "boolean";
        const patch = onlyActive ? { active: input.active as boolean } : { ...this.message(input), ...this.stepInput(input) };
        const [row] = await exec().update(marketingSequenceSteps).set({ ...patch, updatedAt: new Date() }).where(eq(marketingSequenceSteps.id, id)).returning();
        if (!row) throw errorResponseMessage.resourceNotFound("Step");
        return row;
    }

    async deleteStep(id: string) {
        if (!isUuid(id)) throw errorResponseMessage.resourceNotFound("Step");
        const [row] = await exec().delete(marketingSequenceSteps).where(eq(marketingSequenceSteps.id, id)).returning();
        if (!row) throw errorResponseMessage.resourceNotFound("Step");
        return { deleted: true };
    }

    /**
     * Sends each active step to the customers it's due for: signed up at
     * least delayDays ago, whose due time came after the step was made (no
     * backdating to older customers), not sent it before, still in its group
     * when it has one. At most 500 per step per run.
     */
    async runSequence() {
        const steps = await exec().select().from(marketingSequenceSteps).where(eq(marketingSequenceSteps.active, true));
        let total = 0;
        for (const step of steps) {
            const group = (step.onlyIf && step.onlyIf in SEGMENTS ? step.onlyIf : "everyone") as Segment;
            const people = await rows(sql`
                select s.id, s.email, s.first_name, s.marketing_opt_out_at from (${this.base(group)}) s
                where s.created_at + make_interval(days => ${step.delayDays}) <= now()
                  and s.created_at + make_interval(days => ${step.delayDays}) >= ${step.createdAt}
                  and not exists (select 1 from marketing_sends m where m.step_id = ${step.id} and m.user_id = s.id)
                limit 500
            `);
            if (!people.length) continue;
            await this.deliver(people, step, { stepId: step.id });
            total += people.length;
        }
        if (total) logger.info("Sign-up sequence sent", { people: total });
        return total;
    }

    /**
     * Whether everyone hears from us at least twice a week: active customers
     * by how many marketing messages (campaigns and sequence emails) reached
     * them in the last 7 days, and what's scheduled for the next 7.
     */
    async coverage() {
        const [r] = await rows(sql`
            with heard as (
                select user_id, count(*) as n from marketing_sends where created_at >= now() - interval '7 days' group by user_id
            )
            select count(*) as customers,
                count(*) filter (where coalesce(h.n, 0) = 0) as none,
                count(*) filter (where coalesce(h.n, 0) = 1) as once,
                count(*) filter (where coalesce(h.n, 0) >= 2) as twice
            from users u left join heard h on h.user_id = u.id
            where u.role <> ${ADMIN} and u.status = 'active'
        `);
        const upcoming = await exec().select({ id: marketingCampaigns.id, title: marketingCampaigns.title, segment: marketingCampaigns.segment, scheduledFor: marketingCampaigns.scheduledFor })
            .from(marketingCampaigns)
            .where(and(eq(marketingCampaigns.status, "scheduled"), lte(marketingCampaigns.scheduledFor, new Date(Date.now() + 7 * 24 * 3600_000))))
            .orderBy(marketingCampaigns.scheduledFor);
        const toEveryone = upcoming.filter((c) => c.segment === "everyone").length;
        return {
            customers: Number(r?.customers ?? 0),
            heardNone: Number(r?.none ?? 0),
            heardOnce: Number(r?.once ?? 0),
            heardTwiceOrMore: Number(r?.twice ?? 0),
            upcoming: upcoming.map((c) => ({ ...c, segmentLabel: SEGMENTS[c.segment as Segment] ?? c.segment })),
            // Two to everyone in the next 7 days keeps the twice-a-week promise
            nextWeekOnTrack: toEveryone >= 2,
        };
    }

    async campaigns(limit = 50) {
        const list = await exec().select({ c: marketingCampaigns, first: users.firstName, last: users.lastName })
            .from(marketingCampaigns).leftJoin(users, eq(users.id, marketingCampaigns.sentBy))
            .orderBy(desc(marketingCampaigns.createdAt)).limit(limit);
        return list.map(({ c, first, last }) => ({ ...c, sentByName: `${first ?? ""} ${last ?? ""}`.trim() || null, segmentLabel: SEGMENTS[c.segment as Segment] ?? c.segment }));
    }

    /** Records a call / WhatsApp / email with a customer, and when to follow up */
    async log(staffId: string, input: { customerId?: unknown; channel?: unknown; outcome?: unknown; note?: unknown; followUpAt?: unknown }) {
        const customerId = String(input.customerId ?? "");
        const channel = String(input.channel ?? "") as (typeof CHANNELS)[number];
        const outcome = String(input.outcome ?? "") as (typeof OUTCOMES)[number];
        if (!isUuid(customerId)) throw errorResponseMessage.createError(400, "Which customer?", ErrorSeverity.LOW);
        if (!CHANNELS.includes(channel)) throw errorResponseMessage.createError(400, "How did you reach them?", ErrorSeverity.LOW);
        if (!OUTCOMES.includes(outcome)) throw errorResponseMessage.createError(400, "What happened?", ErrorSeverity.LOW);
        const followUpAt = input.followUpAt ? new Date(String(input.followUpAt)) : null;
        if (followUpAt && isNaN(followUpAt.getTime())) throw errorResponseMessage.createError(400, "Pick a follow-up date", ErrorSeverity.LOW);
        // Reaching out again settles that person's earlier follow-ups
        await exec().update(outreachLogs).set({ followUpDoneAt: new Date() })
            .where(and(eq(outreachLogs.customerId, customerId), isNotNull(outreachLogs.followUpAt), isNull(outreachLogs.followUpDoneAt)));
        const [row] = await exec().insert(outreachLogs).values({
            customerId, staffId, channel, outcome, note: String(input.note ?? "").trim().slice(0, 1000) || null, followUpAt,
        }).returning();
        return row;
    }

    /** One customer's contact history (newest first) */
    async history(customerId: string) {
        if (!isUuid(customerId)) return [];
        const list = await exec().select({ o: outreachLogs, first: users.firstName, last: users.lastName })
            .from(outreachLogs).leftJoin(users, eq(users.id, outreachLogs.staffId))
            .where(eq(outreachLogs.customerId, customerId)).orderBy(desc(outreachLogs.createdAt)).limit(100);
        return list.map(({ o, first, last }) => ({ ...o, staffName: `${first ?? ""} ${last ?? ""}`.trim() }));
    }

    /** Follow-ups that are due (for one staff member, or everyone) */
    async followUps(staffId?: string) {
        const list = await exec().select({ o: outreachLogs, cf: users.firstName, cl: users.lastName, email: users.email, phone: users.phoneNumber, whatsapp: users.whatsappNumber })
            .from(outreachLogs).innerJoin(users, eq(users.id, outreachLogs.customerId))
            .where(and(isNotNull(outreachLogs.followUpAt), isNull(outreachLogs.followUpDoneAt), lte(outreachLogs.followUpAt, new Date(Date.now() + 24 * 3600_000)), staffId ? eq(outreachLogs.staffId, staffId) : undefined))
            .orderBy(outreachLogs.followUpAt).limit(300);
        return list.map(({ o, cf, cl, email, phone, whatsapp }) => ({ ...o, customer: { id: o.customerId, name: `${cf ?? ""} ${cl ?? ""}`.trim(), email, phone, whatsapp: whatsapp ?? phone } }));
    }

    async completeFollowUp(id: string) {
        if (!isUuid(id)) throw errorResponseMessage.resourceNotFound("Follow-up");
        const [row] = await exec().update(outreachLogs).set({ followUpDoneAt: new Date() }).where(and(eq(outreachLogs.id, id), isNull(outreachLogs.followUpDoneAt))).returning();
        if (!row) throw errorResponseMessage.resourceNotFound("Follow-up");
        return row;
    }

    /**
     * Each staff member's results in a period: contacts logged, people reached,
     * first transactions within 30 days of a contact (conversions), and
     * follow-ups kept on time.
     */
    async performance(from?: Date, to?: Date) {
        const start = from ?? new Date(Date.now() - 30 * 24 * 3600_000);
        const end = to ?? new Date();
        const list = await rows(sql`
            with ev as (${EVENTS}),
            firsts as (select user_id, min(created_at) as first_event from ev group by user_id),
            logs as (select * from outreach_logs where created_at >= ${start} and created_at <= ${end})
            select l.staff_id, trim(coalesce(s.first_name, '') || ' ' || coalesce(s.last_name, '')) as name, s.email,
                count(*) as contacts,
                count(distinct l.customer_id) as people,
                count(*) filter (where l.outcome in ('reached', 'interested', 'feedback')) as reached,
                count(*) filter (where l.outcome = 'feedback') as feedback,
                count(distinct l.customer_id) filter (where f.first_event > l.created_at and f.first_event <= l.created_at + interval '30 days') as converted,
                count(*) filter (where l.follow_up_at is not null) as follow_ups,
                count(*) filter (where l.follow_up_at is not null and l.follow_up_done_at is not null and l.follow_up_done_at <= l.follow_up_at + interval '1 day') as kept
            from logs l join users s on s.id = l.staff_id
            left join firsts f on f.user_id = l.customer_id
            group by l.staff_id, s.first_name, s.last_name, s.email
            order by converted desc, contacts desc
        `);
        return {
            from: start, to: end,
            staff: list.map((r) => ({
                staffId: String(r.staff_id), name: r.name || r.email, email: r.email,
                contacts: Number(r.contacts), people: Number(r.people), reached: Number(r.reached), feedback: Number(r.feedback),
                conversions: Number(r.converted),
                followUps: Number(r.follow_ups), followUpsKept: Number(r.kept),
            })),
        };
    }

    /** The unsubscribe link in a campaign email */
    async unsubscribe(userId: unknown, token: unknown) {
        const id = String(userId ?? "");
        if (!isUuid(id) || typeof token !== "string" || token.length !== 32) throw errorResponseMessage.createError(400, "This link isn't valid", ErrorSeverity.LOW);
        const expected = Buffer.from(unsubscribeToken(id));
        const given = Buffer.from(token);
        if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw errorResponseMessage.createError(400, "This link isn't valid", ErrorSeverity.LOW);
        await exec().update(users).set({ marketingOptOutAt: new Date() }).where(and(eq(users.id, id), isNull(users.marketingOptOutAt)));
        return { unsubscribed: true };
    }
}

export const unsubscribeTokenFor = unsubscribeToken;
export default new MarketingService();
