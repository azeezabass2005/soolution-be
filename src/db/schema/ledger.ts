import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { decimal, id, timestamps, timestamptz } from "../columns";
import { users } from "./users";
import { wallets } from "./wallets";
import type {
    AccountStatus,
    AccountType,
    JournalDirection,
    JournalSource,
    LedgerAlertSeverity,
    ReconciliationRunMode,
    ReconciliationStatus,
    WebhookProvider,
    WebhookStatus,
} from "../../types/enums";

/** Chart of accounts. `balance` is a cached projection of the journal. */
export const accounts = pgTable(
    "accounts",
    {
        id: id(),
        /** System accounts use fixed codes (SUSPENSE_NGN); user wallets use USER_WALLET_{CUR}:{userId} */
        code: text("code").notNull().unique("accounts_code_key"),
        type: text("type").$type<AccountType>().notNull(),
        currency: text("currency").notNull(),
        name: text("name").notNull(),
        ownerUser: uuid("owner_user_id").references(() => users.id),
        ownerWallet: uuid("owner_wallet_id").references(() => wallets.id),
        balance: decimal("balance").notNull().default(0),
        isSystem: boolean("is_system").notNull().default(false),
        status: text("status").$type<AccountStatus>().notNull().default("active"),
        description: text("description"),
        balanceUpdatedAt: timestamptz("balance_updated_at"),
        ...timestamps(),
    },
    (t) => [index("accounts_type_currency_idx").on(t.type, t.currency), index("accounts_owner_user_idx").on(t.ownerUser)]
);

/** Double-entry journal: every leg of one posting shares a txGroupId. Append-only. */
export const journalEntries = pgTable(
    "journal_entries",
    {
        id: id(),
        txGroupId: text("tx_group_id").notNull(),
        accountCode: text("account_code").notNull(),
        account: uuid("account_id").notNull().references(() => accounts.id),
        direction: text("direction").$type<JournalDirection>().notNull(),
        amount: decimal("amount").notNull(),
        currency: text("currency").notNull(),
        reference: text("reference").notNull(),
        source: text("source").$type<JournalSource>().notNull(),
        description: text("description").notNull(),
        externalRefProvider: text("external_ref_provider"),
        externalRefId: text("external_ref_id"),
        metadata: jsonb("metadata").$type<Record<string, unknown>>(),
        postedAt: timestamptz("posted_at").notNull().defaultNow(),
        postedBy: uuid("posted_by"),
        /** Set when a later posting reverses this leg */
        reversedBy: text("reversed_by"),
        ...timestamps(),
    },
    (t) => [
        index("journal_entries_tx_group_idx").on(t.txGroupId),
        index("journal_entries_account_posted_idx").on(t.accountCode, t.postedAt),
        index("journal_entries_reference_idx").on(t.reference),
        index("journal_entries_source_idx").on(t.source),
        index("journal_entries_posted_idx").on(t.postedAt),
        index("journal_entries_external_ref_idx").on(t.externalRefProvider, t.externalRefId),
        check("journal_entries_amount_check", sql`${t.amount} > 0`),
        check("journal_entries_direction_check", sql`${t.direction} in ('debit', 'credit')`),
    ]
);

/** Every inbound webhook, verbatim, before it is processed */
export const webhookEvents = pgTable(
    "webhook_events",
    {
        id: id(),
        provider: text("provider").$type<WebhookProvider>().notNull(),
        event: text("event"),
        externalId: text("external_id"),
        signature: text("signature"),
        signatureValid: boolean("signature_valid").notNull().default(false),
        headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
        payload: jsonb("payload").$type<any>().notNull(),
        receivedAt: timestamptz("received_at").notNull().defaultNow(),
        processedAt: timestamptz("processed_at"),
        status: text("status").$type<WebhookStatus>().notNull().default("received"),
        error: text("error"),
        txGroupId: text("tx_group_id"),
        replayOf: uuid("replay_of_id"),
        ...timestamps(),
    },
    (t) => [
        index("webhook_events_provider_status_idx").on(t.provider, t.status, t.receivedAt),
        index("webhook_events_event_idx").on(t.event),
        index("webhook_events_external_idx").on(t.externalId),
        index("webhook_events_received_idx").on(t.receivedAt),
        index("webhook_events_tx_group_idx").on(t.txGroupId),
    ]
);

export interface WalletProof {
    walletsChecked: number;
    mismatches: Array<{ walletId: string; userId?: string; expected: number; actual: number; delta: number }>;
}
export interface AccountProof {
    accountsChecked: number;
    mismatches: Array<{ code: string; expected: number; actual: number; delta: number }>;
}
export interface LedgerProof {
    txGroupsChecked: number;
    unbalancedGroups: Array<{ txGroupId: string; debits: number; credits: number; delta: number }>;
}
export interface ProviderProof {
    paystack?: { internalCashBalance: number; providerBalance?: number; delta?: number; fetchedAt: Date; error?: string };
    yellowcard?: { internalFloat: number; providerBalance?: number; delta?: number; fetchedAt: Date; error?: string };
}
export interface InFlightSummary {
    paystackTransfers: number;
    ycPayments: number;
    ycCollections: number;
}
export interface SuspenseSummary {
    totalUnattributed: number;
    count: number;
}

export const reconciliationReports = pgTable(
    "reconciliation_reports",
    {
        id: id(),
        startedAt: timestamptz("started_at").notNull().defaultNow(),
        finishedAt: timestamptz("finished_at"),
        runBy: uuid("run_by"),
        runMode: text("run_mode").$type<ReconciliationRunMode>().notNull().default("on_demand"),
        walletProof: jsonb("wallet_proof").$type<WalletProof>().notNull().default({ walletsChecked: 0, mismatches: [] }),
        accountProof: jsonb("account_proof").$type<AccountProof>().notNull().default({ accountsChecked: 0, mismatches: [] }),
        ledgerProof: jsonb("ledger_proof").$type<LedgerProof>().notNull().default({ txGroupsChecked: 0, unbalancedGroups: [] }),
        providerProof: jsonb("provider_proof").$type<ProviderProof>(),
        inFlight: jsonb("in_flight").$type<InFlightSummary>().notNull().default({ paystackTransfers: 0, ycPayments: 0, ycCollections: 0 }),
        suspense: jsonb("suspense").$type<SuspenseSummary>().notNull().default({ totalUnattributed: 0, count: 0 }),
        status: text("status").$type<ReconciliationStatus>().notNull().default("clean"),
        notes: text("notes"),
        ...timestamps(),
    },
    (t) => [index("reconciliation_reports_started_idx").on(t.startedAt), index("reconciliation_reports_status_idx").on(t.status)]
);

export const ledgerAlerts = pgTable(
    "ledger_alerts",
    {
        id: id(),
        severity: text("severity").$type<LedgerAlertSeverity>().notNull(),
        code: text("code").notNull(),
        accountCode: text("account_code"),
        txGroupId: text("tx_group_id"),
        expected: decimal("expected"),
        actual: decimal("actual"),
        delta: decimal("delta"),
        message: text("message").notNull(),
        metadata: jsonb("metadata").$type<Record<string, unknown>>(),
        acknowledgedAt: timestamptz("acknowledged_at"),
        acknowledgedBy: uuid("acknowledged_by"),
        ...timestamps(),
    },
    (t) => [
        index("ledger_alerts_severity_idx").on(t.severity, t.createdAt),
        index("ledger_alerts_code_idx").on(t.code),
        index("ledger_alerts_account_idx").on(t.accountCode),
        index("ledger_alerts_unacknowledged_idx").on(t.createdAt).where(sql`${t.acknowledgedAt} is null`),
    ]
);

/**
 * What it cost to move money around (rebalancing between providers, buying
 * USD, bank charges): recorded by admins, taken off gross profit to give net.
 */
export const treasuryExpenses = pgTable(
    "treasury_expenses",
    {
        id: id(),
        amountNgn: decimal("amount_ngn").notNull(),
        category: text("category").notNull(),
        note: text("note"),
        /** The day it happened, YYYY-MM-DD (Lagos) */
        occurredOn: text("occurred_on").notNull(),
        createdBy: uuid("created_by"),
        ...timestamps(),
    },
    (t) => [index("treasury_expenses_day_idx").on(t.occurredOn)]
);

/**
 * Naira per USD for each day, as recorded on that day (our buy rate when we
 * set one, else YellowCard's). Admin figures shown in USD use the rate of the
 * day each amount moved, so a later rate never changes past figures.
 */
export const usdRateDays = pgTable("usd_rate_days", {
    day: text("day").primaryKey(),
    ngnPerUsd: decimal("ngn_per_usd").notNull(),
    /** "market": a day before we recorded our own, filled in from the published market rate (see usd-rates.service backfill) */
    source: text("source").$type<"ours" | "yellowcard" | "market">().notNull(),
    ...timestamps(),
});

/**
 * Rates sampled every few minutes (naira per USD, KES, GHS…), kept a few
 * days, to see when the market is moving fast (money movement's volatile
 * market mode).
 */
export const rateSamples = pgTable(
    "rate_samples",
    {
        id: id(),
        /** What's priced in naira: "USD", "KES", "GHS" */
        key: text("key").notNull(),
        ngnPer: decimal("ngn_per").notNull(),
        at: timestamptz("at").notNull().defaultNow(),
    },
    (t) => [index("rate_samples_key_at_idx").on(t.key, t.at)]
);

/**
 * A time money should move to (or between) provider wallets, and why: one of
 * the four modes (volatile market, batch, large volume, daily). `plan` says
 * how much each wallet needs; a person marks it done, or the automatic part
 * (OGateway's conversions) records what it did.
 */
export const moneyMoves = pgTable(
    "money_moves",
    {
        id: id(),
        mode: text("mode").$type<"volatile" | "batch" | "large" | "daily">().notNull(),
        reason: text("reason").notNull(),
        status: text("status").$type<"due" | "done" | "dismissed">().notNull().default("due"),
        /** [{ provider, currency, amount, amountNgn, note }] */
        plan: jsonb("plan").$type<Array<Record<string, unknown>>>().notNull().default(sql`'[]'::jsonb`),
        /** The sends it covers (so the same send isn't counted twice) */
        transactionIds: jsonb("transaction_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
        /** What was done automatically, and what failed */
        executed: jsonb("executed").$type<Array<Record<string, unknown>>>(),
        doneAt: timestamptz("done_at"),
        doneBy: uuid("done_by").references(() => users.id, { onDelete: "set null" }),
        ...timestamps(),
    },
    (t) => [index("money_moves_created_idx").on(t.createdAt)]
);

/**
 * Money moved between our provider accounts, or out to our bank, done in
 * admin or recorded there (see MONEY-MOVEMENT.md):
 *
 *   ghs_ngn   GHS at Spotflow → USDT → NGN at Fincra
 *   usd_ngn   USD at YellowCard (as USDT) → NGN at Fincra
 *   ngn_usd   NGN at Fincra → USDT → USD at YellowCard
 *   ngn_bank  NGN at Fincra → our bank (our own money only)
 * (Neutral codes: staff responses have provider names replaced.)
 *
 * Rates are as the market quotes them: 1 USDT = `usdtLocal` GHS and
 * 1 USDT = `usdtNgn` NGN. `ngnPerUnit` is what one unit of the money moved
 * (a cedi, or a USD) was worth in naira on this move, worked out by the
 * server; the transactions it covers are costed at it in profit.
 * `chargesNgn` is the whole cost of the move, taken off net profit.
 */
export const treasuryMoves = pgTable(
    "treasury_moves",
    {
        id: id(),
        reference: text("reference").notNull(),
        flow: text("flow").$type<"ghs_ngn" | "kes_ngn" | "usd_ngn" | "ngn_usd" | "ngn_bank">().notNull(),
        /** record: done outside and written down here; move_now: sent from here through the provider */
        mode: text("mode").$type<"record" | "move_now">().notNull().default("record"),
        /**
         * float: our own money for pre-funding; user_funds: covers the transactions listed;
         * mixed: both (the transactions, plus `floatAmount` of float); own_money: profit to our bank
         */
        purpose: text("purpose").$type<"float" | "user_funds" | "mixed" | "own_money">().notNull(),
        /** mixed: the float part, in the source currency */
        floatAmount: decimal("float_amount"),
        /** An edit: the move this one replaced (that one is voided) */
        replacesMoveId: uuid("replaces_move_id"),
        /**
         * recorded: counts. awaiting_approval: dated to a closed day, waiting for a super admin.
         * processing / failed: a move-now payout. rejected / voided: doesn't count, its transactions are free again.
         */
        status: text("status").$type<"recorded" | "awaiting_approval" | "processing" | "failed" | "rejected" | "voided">().notNull(),
        /** The day the money moved, YYYY-MM-DD (Lagos) */
        occurredOn: text("occurred_on").notNull(),
        sourceCurrency: text("source_currency").notNull(),
        destinationCurrency: text("destination_currency").notNull(),
        amountSent: decimal("amount_sent").notNull(),
        amountLanded: decimal("amount_landed").notNull(),
        /** GHS per USDT (Spotflow → Fincra only) */
        usdtLocal: decimal("usdt_local"),
        /** NGN per USDT (every flow through USDT) */
        usdtNgn: decimal("usdt_ngn"),
        /** Naira per unit of the money moved (per cedi or per USD); null for Fincra → our bank */
        ngnPerUnit: decimal("ngn_per_unit"),
        chargesNgn: decimal("charges_ngn").notNull().default(0),
        /** The transactions' total in cedis (ghs_ngn) or USD (usd_ngn, ngn_usd), as worked out when recorded */
        selectedTotal: decimal("selected_total").notNull().default(0),
        transactionCount: integer("transaction_count").notNull().default(0),
        note: text("note"),
        /** Move now: the provider's reference, status and any failure */
        payout: jsonb("payout").$type<Record<string, unknown>>(),
        createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
        decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
        decidedAt: timestamptz("decided_at"),
        decisionNote: text("decision_note"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("treasury_moves_reference_key").on(t.reference),
        index("treasury_moves_day_idx").on(t.occurredOn),
        index("treasury_moves_status_idx").on(t.status),
    ]
);

/**
 * A transaction a move covers. Each transaction is covered once: the unique
 * index enforces it, and a voided or rejected move's rows are deleted.
 */
export const treasuryMoveItems = pgTable(
    "treasury_move_items",
    {
        id: id(),
        moveId: uuid("move_id").notNull().references(() => treasuryMoves.id, { onDelete: "cascade" }),
        transactionId: uuid("transaction_id").notNull(),
        /** In the transaction's own currency */
        amount: decimal("amount").notNull(),
        currency: text("currency").notNull(),
        /** What it came to in the move's source currency (cedis, or USD) */
        sourceAmount: decimal("source_amount").notNull(),
        /** Naira per unit of the transaction's currency on this move: its cost (send) or worth (receive) in profit */
        unitRateNgn: decimal("unit_rate_ngn").notNull(),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("treasury_move_items_transaction_key").on(t.transactionId),
        index("treasury_move_items_move_idx").on(t.moveId),
    ]
);

/** Days whose moves are locked: changing them, or adding to them, needs a super admin */
export const treasuryDays = pgTable("treasury_days", {
    day: text("day").primaryKey(),
    closedAt: timestamptz("closed_at").notNull().defaultNow(),
    closedBy: uuid("closed_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
});

/**
 * Money moved from admin through a provider ("Move money"): a withdrawal,
 * conversion or crypto send. Its record ("Record a move") can be paired with it.
 */
export const treasuryTransfers = pgTable(
    "treasury_transfers",
    {
        id: id(),
        /** Neutral codes in staff responses (provider names are replaced) */
        provider: text("provider").notNull(),
        kind: text("kind").$type<"withdraw" | "convert" | "crypto_send" | "fund" | "momo">().notNull(),
        amount: decimal("amount").notNull(),
        currency: text("currency").notNull(),
        /** Conversions: what it became */
        toCurrency: text("to_currency"),
        toAmount: decimal("to_amount"),
        /** Bank, wallet or account it went to, masked */
        destination: text("destination"),
        providerReference: text("provider_reference"),
        status: text("status").notNull().default("submitted"),
        note: text("note"),
        /** The recorded move it's paired with */
        moveId: uuid("move_id").references(() => treasuryMoves.id, { onDelete: "set null" }),
        pairedBy: uuid("paired_by").references(() => users.id, { onDelete: "set null" }),
        createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
        ...timestamps(),
    },
    (t) => [index("treasury_transfers_created_idx").on(t.createdAt), index("treasury_transfers_move_idx").on(t.moveId)]
);

/**
 * Changes that wait for a super admin: another admin's edit or deletion of a
 * recorded move, or a change to a saved destination (our bank, whitelisted wallets, top-up addresses).
 */
export const treasuryChangeRequests = pgTable(
    "treasury_change_requests",
    {
        id: id(),
        kind: text("kind").$type<"move_edit" | "move_void" | "saved_destination">().notNull(),
        moveId: uuid("move_id").references(() => treasuryMoves.id, { onDelete: "cascade" }),
        /** move_edit: the new move; saved_destination: { target, value } */
        payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
        reason: text("reason"),
        status: text("status").$type<"pending" | "approved" | "rejected" | "withdrawn">().notNull().default("pending"),
        requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
        decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
        decidedAt: timestamptz("decided_at"),
        decisionNote: text("decision_note"),
        ...timestamps(),
    },
    (t) => [index("treasury_change_requests_status_idx").on(t.status, t.createdAt)]
);
