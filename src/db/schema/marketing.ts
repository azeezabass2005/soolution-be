import { index, integer, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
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
        ...timestamps(),
    },
    (t) => [index("marketing_campaigns_created_idx").on(t.createdAt)]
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
