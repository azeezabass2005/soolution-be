import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { decimal, id, timestamps, timestamptz } from "../columns";
import { users } from "./users";
import type { AlipayPlatform, DetailType, InstitutionType, PaymentLinkCollectField, PaymentLinkUsage, TransactionStatus } from "../../types/enums";

export const paymentLinks = pgTable(
    "payment_links",
    {
        id: id(),
        user: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        /** Public, unguessable id used in the link URL */
        slug: text("slug").notNull().unique("payment_links_slug_key"),
        currency: text("currency").notNull(),
        /** For a currency several countries share (XOF, XAF): where the payer pays from; null means the default */
        country: text("country"),
        toCurrency: text("to_currency").notNull().default("NGN"),
        amount: decimal("amount"),
        title: text("title"),
        description: text("description"),
        active: boolean("active").notNull().default(true),
        usage: text("usage").$type<PaymentLinkUsage>().notNull().default("reusable"),
        /** Where the payer is sent after a successful payment (optional) */
        redirectUrl: text("redirect_url"),
        /** Details the payer must give: "name", "email", "phone" */
        collectFields: jsonb("collect_fields").$type<PaymentLinkCollectField[]>().notNull().default([]),
        /**
         * When the owner deleted it. Deleted links are hidden from the owner and
         * 404 for payers, but kept so the payments made through them still point
         * at a real link.
         */
        deletedAt: timestamptz("deleted_at"),
        ...timestamps(),
    },
    (t) => [
        index("payment_links_user_idx").on(t.user, t.createdAt),
        check("payment_links_amount_check", sql`${t.amount} is null or ${t.amount} >= 0`),
    ]
);

export const transactions = pgTable(
    "transactions",
    {
        id: id(),
        user: uuid("user_id").notNull().references(() => users.id),
        reference: text("reference").notNull().unique("transactions_reference_key"),
        /** Opaque, non-enumerable token backing the public receipt verify page */
        receiptToken: text("receipt_token").unique("transactions_receipt_token_key"),
        amount: decimal("amount").notNull(),
        currency: text("currency").notNull(),
        fromCurrency: text("from_currency").notNull(),
        detailType: text("detail_type").$type<DetailType>().notNull(),
        status: text("status").$type<TransactionStatus>().notNull().default("pending"),
        initiatedAt: timestamptz("initiated_at").notNull().defaultNow(),
        completedAt: timestamptz("completed_at"),
        failedAt: timestamptz("failed_at"),
        cancelReason: text("cancel_reason"),
        /** What the provider said when it refused or failed the payment (super admins only; redacted for everyone else) */
        providerMessage: text("provider_message"),
        /**
         * A large receive's naira, credited but held for checks: the amount
         * held, and when / by whom it was released for withdrawal.
         */
        heldAmount: decimal("held_amount"),
        heldReleasedAt: timestamptz("held_released_at"),
        heldReleasedBy: uuid("held_released_by"),
        // FX snapshot captured when the transaction is created
        lockedRate: decimal("locked_rate"),
        /** USD value at creation; counts towards the user's daily tier limit */
        /** Old USD valuation, no longer used */
        usdValue: decimal("usd_value"),
        /** Value in NGN, counted against the owner's daily tier limit */
        ngnValue: decimal("ngn_value"),
        lockedRateFromCurrency: text("locked_rate_from_currency"),
        lockedRateToCurrency: text("locked_rate_to_currency"),
        lockedRateAt: timestamptz("locked_rate_at"),
        /** The payment link the payer used, for collections started from one */
        paymentLink: uuid("payment_link_id").references(() => paymentLinks.id, { onDelete: "set null" }),
        payerName: text("payer_name"),
        payerEmail: text("payer_email"),
        payerPhone: text("payer_phone"),
        /** Why the money moved, where the type alone doesn't say: "top_up" = the user paid GHS in themselves */
        purpose: text("purpose").$type<"top_up">(),
        /** Why the money moved (YellowCard's reason list) and the user's note */
        reason: text("reason"),
        narration: text("narration"),
        /** The last status the user was told about (the notifier tells them once per final status) */
        notifiedStatus: text("notified_status"),
        ...timestamps(),
    },
    (t) => [
        index("transactions_user_status_idx").on(t.user, t.status, t.detailType),
        index("transactions_user_created_idx").on(t.user, t.createdAt),
        index("transactions_status_initiated_idx").on(t.status, t.initiatedAt),
        index("transactions_detail_type_initiated_idx").on(t.detailType, t.initiatedAt),
        index("transactions_currency_created_idx").on(t.currency, t.createdAt),
        index("transactions_payment_link_idx").on(t.paymentLink, t.status),
        check("transactions_amount_check", sql`${t.amount} > 0`),
        check("transactions_currency_check", sql`${t.currency} ~ '^[A-Z]{3,4}$' and ${t.fromCurrency} ~ '^[A-Z]{3,4}$'`),
    ]
);

/** Snapshot of a company bank account shown to the payer of a manual transfer */
export interface BankAccountSnapshot {
    id?: string;
    currency?: string;
    accountNumber?: string;
    accountName?: string;
    bankName?: string;
    bankCode?: string | null;
    isDefault?: boolean;
    [key: string]: unknown;
}

/** One row per transaction (was the `details` virtual on Transaction) */
export const transactionDetails = pgTable(
    "transaction_details",
    {
        id: id(),
        transactionId: uuid("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
        type: text("type").$type<DetailType>().notNull(),

        // Alipay / WeChat
        platform: text("platform").$type<AlipayPlatform>(),
        alipayNo: text("alipay_no"),
        alipayName: text("alipay_name"),
        qrCodeUrl: text("qr_code_url"),
        /** Receipt the admin uploads after paying out */
        payInReceiptUrl: text("pay_in_receipt_url"),
        /** Receipt the user uploads after paying in */
        payOutReceiptUrl: text("pay_out_receipt_url"),
        bankAccountDetails: jsonb("bank_account_details").$type<BankAccountSnapshot>().notNull().default({}),
        fromAmount: decimal("from_amount"),

        // Bank transfer / mobile money
        institutionType: text("institution_type").$type<InstitutionType | string>(),
        country: text("country"),
        bankName: text("bank_name"),
        accountNumber: text("account_number"),
        accountName: text("account_name"),
        momoNetwork: text("momo_network"),
        momoNumber: text("momo_number"),
        momoName: text("momo_name"),

        // YellowCard
        ycCollectionId: text("yc_collection_id"),
        ycPaymentId: text("yc_payment_id"),
        ycSequenceId: text("yc_sequence_id"),
        ycChannelId: text("yc_channel_id"),
        ycNetworkId: text("yc_network_id"),
        ycStatus: text("yc_status"),
        ycRawPayload: jsonb("yc_raw_payload").$type<unknown>(),

        // OGateway
        ogId: text("og_id"),
        ogReference: text("og_reference"),
        ogChannel: text("og_channel"),
        ogNetwork: text("og_network"),
        ogBank: text("og_bank"),
        ogStatus: text("og_status"),
        ogRawPayload: jsonb("og_raw_payload").$type<unknown>(),

        // Fincra (GHS payouts and payment-link checkouts). providerReference is
        // ours (payout customerReference / checkout reference), providerId Fincra's.
        providerReference: text("provider_reference"),
        providerId: text("provider_id"),
        providerStatus: text("provider_status"),
        providerQuoteReference: text("provider_quote_reference"),
        /** NGN Fincra deducts for an NGN→GHS payout (the quote's amountToCharge) */
        providerCost: decimal("provider_cost"),
        /**
         * NGN per 1 unit of the foreign currency at the provider when this was
         * priced, before our buffer: what it cost us (send) or fetched us
         * (receive). For YellowCard it's through USD, with our own USD rate when set.
         */
        providerRate: decimal("provider_rate"),
        /** YellowCard: the naira per USD providerRate was priced through (so a money move's real rate can replace it) */
        providerUsdRate: decimal("provider_usd_rate"),
        checkoutUrl: text("checkout_url"),
        providerPayload: jsonb("provider_payload").$type<unknown>(),

        // Fee / markup snapshot
        feeAmount: decimal("fee_amount").notNull().default(0),
        feePercent: decimal("fee_percent").notNull().default(0),
        providerFeePercent: decimal("provider_fee_percent").notNull().default(0),
        markupPercent: decimal("markup_percent").notNull().default(0),

        // Which wallet paid for a send
        fundingCurrency: text("funding_currency"),
        fundingAmount: decimal("funding_amount"),
        fundingFee: decimal("funding_fee"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("transaction_details_transaction_key").on(t.transactionId),
        index("transaction_details_yc_sequence_idx").on(t.ycSequenceId),
        index("transaction_details_yc_collection_idx").on(t.ycCollectionId),
        index("transaction_details_yc_payment_idx").on(t.ycPaymentId),
        index("transaction_details_og_reference_idx").on(t.ogReference),
        index("transaction_details_og_id_idx").on(t.ogId),
        uniqueIndex("transaction_details_provider_reference_key").on(t.providerReference).where(sql`${t.providerReference} is not null`),
    ]
);

export const idempotencyKeys = pgTable(
    "idempotency_keys",
    {
        id: id(),
        key: text("key").notNull().unique("idempotency_keys_key_key"),
        userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        transactionId: uuid("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
        expiresAt: timestamptz("expires_at").notNull(),
        ...timestamps(),
    },
    (t) => [index("idempotency_keys_user_idx").on(t.userId, t.key), index("idempotency_keys_expires_idx").on(t.expiresAt)]
);

/** Per-user lock so one transaction at a time is checked against the daily limit */
export const transactionLimitLocks = pgTable("transaction_limit_locks", {
    key: text("key").primaryKey(),
    token: text("token").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
});

/**
 * Audit trail. No foreign keys on purpose: entries must survive whatever they
 * describe and can be written for rows created in a transaction that hasn't
 * committed yet.
 */
export const auditLogs = pgTable(
    "audit_logs",
    {
        id: id(),
        transactionId: uuid("transaction_id"),
        userId: uuid("user_id"),
        action: text("action").notNull(),
        beforeValue: jsonb("before_value").$type<unknown>(),
        afterValue: jsonb("after_value").$type<unknown>(),
        ipAddress: text("ip_address"),
        userAgent: text("user_agent"),
        metadata: jsonb("metadata").$type<Record<string, unknown>>(),
        ...timestamps(),
    },
    (t) => [
        index("audit_logs_transaction_idx").on(t.transactionId, t.createdAt),
        index("audit_logs_user_idx").on(t.userId, t.createdAt),
        index("audit_logs_action_idx").on(t.action, t.createdAt),
        index("audit_logs_created_idx").on(t.createdAt),
    ]
);

/**
 * Turning received foreign currency into naira at the provider: every GHS
 * payment-link receipt at Fincra is converted to NGN once it's confirmed.
 * One row per receipt; retried until Fincra reports it done, then booked.
 */
export const fxConversions = pgTable(
    "fx_conversions",
    {
        id: id(),
        transactionId: uuid("transaction_id").notNull().references(() => transactions.id),
        provider: text("provider").notNull(),
        sourceCurrency: text("source_currency").notNull(),
        destinationCurrency: text("destination_currency").notNull(),
        /** What's converted, in the source currency (what the provider settled to us) */
        sourceAmount: decimal("source_amount").notNull(),
        /** The NGN value the receipt was booked at in the provider's cash account */
        bookedNgn: decimal("booked_ngn").notNull(),
        /** pending (to start or retry) | processing (sent, awaiting the result) | successful | failed (gave up) */
        status: text("status").$type<"pending" | "processing" | "successful" | "failed">().notNull().default("pending"),
        /** Ours, unique per attempt: Fincra refuses a repeat */
        customerReference: text("customer_reference"),
        quoteReference: text("quote_reference"),
        providerReference: text("provider_reference"),
        amountReceived: decimal("amount_received"),
        rate: decimal("rate"),
        attempts: integer("attempts").notNull().default(0),
        lastError: text("last_error"),
        nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
        completedAt: timestamptz("completed_at"),
        /** Naira credited for this receipt that can't leave the wallet until it's converted */
        heldNgn: decimal("held_ngn"),
        heldWalletId: uuid("held_wallet_id"),
        holdReleasedAt: timestamptz("hold_released_at"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("fx_conversions_transaction_key").on(t.transactionId),
        uniqueIndex("fx_conversions_provider_reference_key").on(t.providerReference),
        index("fx_conversions_due_idx").on(t.status, t.nextAttemptAt),
    ]
);

/**
 * Large payouts waiting for an admin: the money is already taken from the
 * user's wallet, the provider hasn't been asked. `payload` holds what's
 * needed to send it once approved.
 */
export const payoutHolds = pgTable(
    "payout_holds",
    {
        id: id(),
        kind: text("kind").$type<"yellowcard_send" | "ghs_send" | "ogateway_send" | "spotflow_send" | "withdrawal">().notNull(),
        user: uuid("user_id").notNull().references(() => users.id),
        transactionId: uuid("transaction_id"),
        walletTransactionId: uuid("wallet_transaction_id"),
        reference: text("reference").notNull(),
        /** Naira value, compared with the approval limit */
        amountNgn: decimal("amount_ngn").notNull(),
        /** What the recipient gets, in their currency */
        amount: decimal("amount").notNull(),
        currency: text("currency").notNull(),
        recipient: text("recipient"),
        payload: jsonb("payload").$type<Record<string, any>>().notNull(),
        status: text("status").$type<"pending" | "approving" | "approved" | "rejected" | "failed">().notNull().default("pending"),
        decidedBy: uuid("decided_by"),
        decidedAt: timestamptz("decided_at"),
        note: text("note"),
        ...timestamps(),
    },
    (t) => [index("payout_holds_status_idx").on(t.status, t.createdAt)]
);

/**
 * Account holders' names we've seen paid or paid from successfully: a mobile
 * money number (or bank account) and the name on it. Filled in automatically
 * when the same number is typed again (always editable). Only learned from
 * completed transactions, so the name is known to be right.
 */
export const knownAccounts = pgTable(
    "known_accounts",
    {
        id: id(),
        currency: text("currency").notNull(),
        /** "momo" or "bank" */
        kind: text("kind").notNull(),
        /** Digits only; mobile numbers in international form (233…, 254…) */
        accountNumber: text("account_number").notNull(),
        /** The network or bank code it was used with, when known */
        network: text("network"),
        accountName: text("account_name").notNull(),
        /** The completed transaction it was last confirmed by */
        transactionId: uuid("transaction_id"),
        confirmedAt: timestamptz("confirmed_at").notNull().defaultNow(),
        ...timestamps(),
    },
    (t) => [uniqueIndex("known_accounts_number_key").on(t.currency, t.kind, t.accountNumber)]
);

/**
 * A customer's own bank account number to be paid into (a Ghana account at
 * Spotflow, for now). Money paid in is converted to naira and credited to
 * their wallet. Renaming isn't possible at the provider, so an approved name
 * change replaces the account (the old one stays linked: a late payment to it
 * still reaches the same customer).
 */
export const receiveAccounts = pgTable(
    "receive_accounts",
    {
        id: id(),
        user: uuid("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
        currency: text("currency").notNull(),
        provider: text("provider").notNull(),
        /** The provider's id for the account (what its webhooks name) */
        providerAccountId: text("provider_account_id").notNull(),
        accountNumber: text("account_number").notNull(),
        accountName: text("account_name").notNull(),
        bankName: text("bank_name"),
        status: text("status").$type<"active" | "replaced">().notNull().default("active"),
        replacedBy: uuid("replaced_by"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("receive_accounts_provider_account_key").on(t.provider, t.providerAccountId),
        uniqueIndex("receive_accounts_active_key").on(t.user, t.currency).where(sql`${t.status} = 'active'`),
    ]
);

/** A customer asking for their account's name to be changed, and why; an admin decides */
export const accountNameRequests = pgTable(
    "account_name_requests",
    {
        id: id(),
        user: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        account: uuid("account_id").notNull().references(() => receiveAccounts.id, { onDelete: "cascade" }),
        currentName: text("current_name").notNull(),
        requestedName: text("requested_name").notNull(),
        reason: text("reason").notNull(),
        status: text("status").$type<"pending" | "approved" | "rejected">().notNull().default("pending"),
        decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
        decidedAt: timestamptz("decided_at"),
        /** Why it was rejected (the customer sees it) */
        note: text("note"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("account_name_requests_pending_key").on(t.account).where(sql`${t.status} = 'pending'`),
        index("account_name_requests_status_idx").on(t.status, t.createdAt),
    ]
);

/**
 * A customer asking for a Ghana account number: what it's for, where they sell
 * (website, social handle), what they sell and their industry. An admin approves
 * (the feature is turned on for them) or rejects with a note they see.
 */
export const ghanaAccountRequests = pgTable(
    "ghana_account_requests",
    {
        id: id(),
        user: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
        purpose: text("purpose").notNull(),
        website: text("website"),
        socialHandle: text("social_handle"),
        products: text("products").notNull(),
        industry: text("industry").notNull(),
        status: text("status").$type<"pending" | "approved" | "rejected">().notNull().default("pending"),
        decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
        decidedAt: timestamptz("decided_at"),
        /** Why it was rejected (the customer sees it) */
        note: text("note"),
        ...timestamps(),
    },
    (t) => [
        uniqueIndex("ghana_account_requests_pending_key").on(t.user).where(sql`${t.status} = 'pending'`),
        index("ghana_account_requests_status_idx").on(t.status, t.createdAt),
    ]
);
