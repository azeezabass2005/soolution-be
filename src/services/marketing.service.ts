import crypto from "crypto";
import { and, desc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { marketingCampaigns, outreachLogs, users } from "../db/schema";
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
    async people(segment: Segment, limit = 300) {
        const list = await rows(sql`
            select s.*, lc.channel as last_channel, lc.outcome as last_outcome, lc.created_at as last_contact_at,
                trim(coalesce(st.first_name, '') || ' ' || coalesce(st.last_name, '')) as last_contact_by,
                (select min(o.follow_up_at) from outreach_logs o where o.customer_id = s.id and o.follow_up_at is not null and o.follow_up_done_at is null) as next_follow_up
            from (${this.base(segment)}) s
            left join lateral (select * from outreach_logs o where o.customer_id = s.id order by o.created_at desc limit 1) lc on true
            left join users st on st.id = lc.staff_id
            order by lc.created_at asc nulls first, s.created_at desc
            limit ${Math.min(Math.max(limit, 1), 1000)}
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

    /** Sends a campaign to a group: in the app to everyone, by email to those who haven't opted out */
    async send(admin: { id: string }, input: { title?: unknown; body?: unknown; link?: unknown; segment?: unknown; channels?: unknown }) {
        const title = String(input.title ?? "").trim().slice(0, 140);
        const body = String(input.body ?? "").trim().slice(0, 2000);
        const segment = String(input.segment ?? "") as Segment;
        const channels = (Array.isArray(input.channels) ? input.channels : []).filter((c): c is "email" | "inapp" => c === "email" || c === "inapp");
        const link = typeof input.link === "string" && input.link.startsWith("/") ? input.link.slice(0, 200) : null;
        if (title.length < 3) throw errorResponseMessage.createError(400, "Give it a title", ErrorSeverity.LOW);
        if (body.length < 3) throw errorResponseMessage.createError(400, "Write the message", ErrorSeverity.LOW);
        if (!(segment in SEGMENTS)) throw errorResponseMessage.createError(400, "Pick who it goes to", ErrorSeverity.LOW);
        if (!channels.length) throw errorResponseMessage.createError(400, "Pick in-app, email or both", ErrorSeverity.LOW);

        const people = await rows(sql`select id, email, first_name, marketing_opt_out_at from (${this.base(segment)}) s`);
        const toEmail = channels.includes("email") ? people.filter((p) => !p.marketing_opt_out_at) : [];
        const [campaign] = await exec().insert(marketingCampaigns).values({
            title, body, link, segment, channels, sentBy: admin.id, recipients: people.length, emailed: toEmail.length,
        }).returning();

        if (channels.includes("inapp")) {
            await inboxService.toUsers(people.map((p) => String(p.id)), { type: "marketing", title, body, link: link ?? undefined, data: { campaignId: campaign.id } });
        }
        // Emails go out in the background, a few at a time, each with its own unsubscribe link
        if (toEmail.length) {
            void (async () => {
                let sent = 0;
                for (let i = 0; i < toEmail.length; i += 5) {
                    await Promise.all(toEmail.slice(i, i + 5).map(async (p) => {
                        const unsubscribe = `${config.FRONTEND_URL}/unsubscribe?u=${p.id}&t=${unsubscribeToken(String(p.id))}`;
                        try {
                            await this.email.sendNotificationEmail(String(p.email), {
                                title, name: p.first_name || "there",
                                // The unsubscribe line is part of the message, so every template shows it
                                message: `${body}\n\nYou're getting this because you have a SolutionPay account. Don't want updates like this? Unsubscribe: ${unsubscribe}`,
                                ...(link ? { actionUrl: `${config.FRONTEND_URL}${link}`, buttonText: "Open SolutionPay" } : {}),
                                unsubscribeUrl: unsubscribe,
                                type: "marketing",
                            } as any);
                            sent += 1;
                        } catch (error: any) {
                            logger.warn("Campaign email failed", { campaignId: campaign.id, error: error?.message });
                        }
                    }));
                }
                logger.info("Campaign emails sent", { campaignId: campaign.id, sent, of: toEmail.length });
            })();
        }
        logger.info("Campaign sent", { campaignId: campaign.id, segment, channels, recipients: people.length, by: admin.id });
        return campaign;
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
