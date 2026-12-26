import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { id, timestamps, timestamptz } from "../columns";
import { users } from "./users";

/** A message sent to a group of users, by email and/or in the app */
export const marketingCampaigns = pgTable(
    "marketing_campaigns",
    {
        id: id(),
        title: text("title").notNull(),
        body: text("body").notNull(),
        /** Where "Open" goes in the app, e.g. /dashboard/user */
        link: text("link"),
        /** Which group: not_verified, verified_not_transacted, once_recently, frequent, at_risk, everyone */
        segment: text("segment").notNull(),
        channels: jsonb("channels").$type<Array<"email" | "inapp">>().notNull(),
        sentBy: uuid("sent_by").references(() => users.id, { onDelete: "set null" }),
        recipients: integer("recipients").notNull().default(0),
        emailed: integer("emailed").notNull().default(0),
        /** sent, scheduled (goes out at scheduledFor), sending, cancelled */
        status: text("status").$type<"sent" | "scheduled" | "sending" | "cancelled">().notNull().default("sent"),
        scheduledFor: timestamptz("scheduled_for"),
        sentAt: timestamptz("sent_at"),
        ...timestamps(),
    },
    (t) => [index("marketing_campaigns_created_idx").on(t.createdAt), index("marketing_campaigns_due_idx").on(t.status, t.scheduledFor)]
);

/**
 * A follow-up email in the sign-up sequence: sent to each customer
 * `delayDays` after they sign up (after the welcome email), optionally only
 * while they're still in a group (e.g. not verified yet). Customers who
 * signed up before a step existed don't get it backdated.
 */
export const marketingSequenceSteps = pgTable(
    "marketing_sequence_steps",
    {
        id: id(),
        title: text("title").notNull(),
        body: text("body").notNull(),
        link: text("link"),
        delayDays: integer("delay_days").notNull(),
        /** Only while they're in this group (a segment key); null for everyone */
        onlyIf: text("only_if"),
        channels: jsonb("channels").$type<Array<"email" | "inapp">>().notNull(),
        active: boolean("active").notNull().default(true),
        createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
        ...timestamps(),
    },
    (t) => [index("marketing_sequence_steps_active_idx").on(t.active)]
);

/** Every marketing message a customer got (a campaign or a sequence step), so no one gets a step twice and the team can see who hears from us */
export const marketingSends = pgTable(
    "marketing_sends",
    {
        id: id(),
        userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        campaignId: uuid("campaign_id").references(() => marketingCampaigns.id, { onDelete: "set null" }),
        stepId: uuid("step_id").references(() => marketingSequenceSteps.id, { onDelete: "set null" }),
        /** Whether an email went (false: in the app only, or opted out of email) */
        emailed: boolean("emailed").notNull().default(false),
        createdAt: timestamptz("created_at").notNull().defaultNow(),
    },
    (t) => [
        index("marketing_sends_user_idx").on(t.userId, t.createdAt),
        uniqueIndex("marketing_sends_step_user_key").on(t.stepId, t.userId).where(sql`${t.stepId} is not null`),
    ]
);

/** One contact a staff member made with a customer (a call, a WhatsApp, an email), its outcome and any follow-up */
export const outreachLogs = pgTable(
    "outreach_logs",
    {
        id: id(),
        customerId: uuid("customer_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        staffId: uuid("staff_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        channel: text("channel").$type<"call" | "whatsapp" | "email" | "note">().notNull(),
        outcome: text("outcome").$type<"reached" | "no_answer" | "wrong_number" | "not_interested" | "interested" | "feedback">().notNull(),
        note: text("note"),
        /** When to try again; cleared (done) when the follow-up is made */
        followUpAt: timestamptz("follow_up_at"),
        followUpDoneAt: timestamptz("follow_up_done_at"),
        ...timestamps(),
    },
    (t) => [index("outreach_logs_customer_idx").on(t.customerId, t.createdAt), index("outreach_logs_staff_idx").on(t.staffId, t.createdAt), index("outreach_logs_followup_idx").on(t.followUpAt)]
);
