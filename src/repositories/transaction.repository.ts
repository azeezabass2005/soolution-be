import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { fxConversions, paymentLinks, transactionDetails, transactions, users, wallets, walletTransactions } from "../db/schema";
import type { Executor } from "../db/client";
import type { PublicUser, Transaction, TransactionDetail, TransactionView, WalletTransaction } from "../types/entities";
import type { DetailType, TransactionStatus, WalletTransactionStatus } from "../types/enums";
import { TRANSACTION_STATUS, REROUTED_REASON } from "../common/constant";
import { pageWindow, toPage, type PageRequest, type Paginated } from "../db/pagination";
import { definedOnly, escapeLike, exec, isUuid, stripNulls, toNumber, upper } from "./utils";
import { toPublicUser, toUser } from "./user.repository";

type TransactionRow = typeof transactions.$inferSelect;
type TransactionInsert = typeof transactions.$inferInsert;

export type NewTransaction = Omit<TransactionInsert, "payerName" | "payerEmail" | "payerPhone" | "user"> & {
    user: string;
    payer?: { name?: string; email?: string; phone?: string };
};

export type TransactionUpdate = Partial<
    Omit<TransactionInsert, "id" | "user" | "reference" | "createdAt" | "updatedAt" | "payerName" | "payerEmail" | "payerPhone">
>;

export function toTransaction(row: TransactionRow): Transaction {
    const { payerName, payerEmail, payerPhone, ...rest } = stripNulls(row);
    return payerName || payerEmail || payerPhone
        ? { ...rest, payer: stripNulls({ name: payerName ?? null, email: payerEmail ?? null, phone: payerPhone ?? null }) }
        : rest;
}

/**
 * Keep completedAt / failedAt consistent with the status on creation, as the
 * Mongoose pre-save hook did.
 */
function normaliseTimestamps(data: TransactionInsert): TransactionInsert {
    const out = { ...data };
    if (out.status === TRANSACTION_STATUS.COMPLETED) {
        out.completedAt ??= new Date();
        out.failedAt = null;
    } else if (out.status === TRANSACTION_STATUS.FAILED) {
        out.failedAt ??= new Date();
        out.completedAt = null;
    } else if (!out.status || out.status === TRANSACTION_STATUS.PENDING || out.status === TRANSACTION_STATUS.PROCESSING) {
        out.completedAt = null;
        out.failedAt = null;
    }
    return out;
}

export interface TransactionListFilter {
    user?: string;
    /** One currency, or any of several */
    currency?: string | string[];
    status?: string;
    createdFrom?: Date;
    createdTo?: Date;
    /** Matches the reference (case-insensitive, partial) */
    search?: string;
    /** Leave out receives (collections and top-ups) that failed or were cancelled: users don't need them, admins do */
    hideFailedReceives?: boolean;
    /** History only: what kind of entry (see HISTORY_KINDS) */
    kind?: HistoryKind;
    /** History only: paid or received in this currency, on either side (wallet entries by their wallet's currency) */
    anyCurrency?: string;
}

/**
 * The kinds of entry a history can be filtered to. Receives are split by how
 * the money came in; deposits and withdrawals are wallet entries.
 */
export const HISTORY_KINDS = ["send", "receive", "payment_link", "ghana_account", "top_up", "other_receive", "exchange", "deposit", "withdrawal"] as const;
export type HistoryKind = typeof HISTORY_KINDS[number];

/**
 * A receive: a top-up, or money collected from a payer through a provider.
 * Sends always record the wallet that paid (funding_currency); receives don't.
 */
const isReceive = sql`(coalesce(${transactions.purpose}, '') = 'top_up' or (
    ${transactions.detailType} in ('yellowcard', 'fincra', 'spotflow', 'ogateway')
    and ${transactions.currency} <> ${transactions.fromCurrency}
    and not exists (select 1 from transaction_details d where d.transaction_id = "transactions"."id" and d.funding_currency is not null)
))`;

/**
 * The wallet statuses a funding can be in for a transaction status filter.
 * undefined means any status; an empty list means no funding matches.
 */
function fundingStatuses(status?: string): WalletTransactionStatus[] | undefined {
    if (!status) return undefined;
    const map: Record<string, WalletTransactionStatus[]> = {
        completed: ["successful"],
        in_progress: ["pending", "processing"],
        pending: ["pending"],
        processing: ["processing"],
        unsuccessful: ["failed", "reversed"],
        failed: ["failed"],
        failure: ["failed"],
        others: ["reversed"],
    };
    return (map[status] ?? []) as WalletTransactionStatus[];
}

/** A wallet's balance either side of one movement a transaction made (a debit, a credit or a refund) */
export type WalletBalanceMove = { currency: string; type: string; amount: number; before: number; after: number; at: Date };

/**
 * The wallet movements of each transaction, oldest first: a send's debit (and
 * any refund), a receive's credit, an exchange's two sides.
 */
async function walletBalancesFor(transactionIds: string[]): Promise<Map<string, WalletBalanceMove[]>> {
    const out = new Map<string, WalletBalanceMove[]>();
    if (!transactionIds.length) return out;
    const rows = await exec()
        .select({
            transactionId: walletTransactions.transactionId,
            type: walletTransactions.type,
            amount: walletTransactions.amount,
            before: walletTransactions.balanceBefore,
            after: walletTransactions.balanceAfter,
            currency: sql<string>`coalesce(${walletTransactions.currency}, ${wallets.currency})`,
            at: walletTransactions.createdAt,
        })
        .from(walletTransactions)
        .innerJoin(wallets, eq(wallets.id, walletTransactions.wallet))
        .where(and(inArray(walletTransactions.transactionId, transactionIds), ne(walletTransactions.status, "failed")))
        .orderBy(walletTransactions.createdAt);
    for (const r of rows) {
        if (!r.transactionId) continue;
        const list = out.get(r.transactionId) ?? [];
        list.push({ currency: r.currency || "NGN", type: r.type, amount: toNumber(r.amount as any), before: toNumber(r.before as any), after: toNumber(r.after as any), at: r.at });
        out.set(r.transactionId, list);
    }
    return out;
}

/** One row of the history page: a transaction, or a wallet funding shaped like one */
export type HistoryRow = TransactionView | (Record<string, unknown> & { isFunding: true });

/** A funding in the shape the transaction lists render */
function fundingAsRow(row: WalletTransaction): HistoryRow {
    const status = row.status === "successful" ? "completed" : row.status;
    return {
        id: row.id,
        reference: row.reference,
        fromCurrency: row.currency || "NGN",
        currency: row.currency || "NGN",
        amount: toNumber(row.amount as any),
        detailType: "funding",
        details: stripNulls({ type: "funding", description: row.description ?? null, // The whole fee the person paid; older deposits only stored our share, so they show none
            fee: (row as any).customerFee != null ? toNumber((row as any).customerFee) : null,
            balanceBefore: toNumber(row.balanceBefore as any), balanceAfter: toNumber(row.balanceAfter as any) }),
        status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...finishedAt(row, status),
        isFunding: true,
    };
}

/** When a wallet entry finished, as the admin's details show it ("Completed" or "Failed") */
function finishedAt(row: WalletTransaction, status: string): { completedAt?: Date; failedAt?: Date } {
    const at = (row as any).completedAt as Date | undefined;
    if (!at) return {};
    if (status === "completed") return { completedAt: at };
    if (status === "failed" || status === "reversed") return { failedAt: at };
    return {};
}

/** A withdrawal to the user's bank, in the same shape (shown with their sends) */
function withdrawalAsRow(row: WalletTransaction): HistoryRow {
    const status = row.status === "successful" ? "completed" : row.status === "reversed" ? "failed" : row.status;
    return {
        id: row.id,
        reference: row.reference,
        fromCurrency: row.currency || "NGN",
        currency: row.currency || "NGN",
        amount: toNumber(row.amount as any),
        detailType: "withdrawal",
        details: stripNulls({
            type: "withdrawal",
            institutionType: "bank",
            accountName: row.recipientAccountName ?? null,
            accountNumber: row.recipientAccountNumber ?? null,
            bankName: row.recipientBankName ?? null,
            fee: (row as any).fee != null ? toNumber((row as any).fee) : null,
            failureReason: row.failureReason ?? null,
            balanceBefore: toNumber(row.balanceBefore as any),
            balanceAfter: toNumber(row.balanceAfter as any),
        }),
        status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...finishedAt(row, status),
        // A wallet entry, not a transaction: no transaction receipt or status checks
        isFunding: true,
        isWithdrawal: true,
    };
}

/**
 * Filters users pick from, each covering the statuses behind it:
 * "in_progress" is anything not finished yet, "unsuccessful" is failed or cancelled.
 */
const STATUS_GROUPS: Record<string, TransactionStatus[]> = {
    in_progress: ["pending", "pending_input", "awaiting_confirmation", "awaiting_kyc_verification", "processing", "awaiting_approval", "waiting_for_funds"] as TransactionStatus[],
    unsuccessful: ["failed", "cancelled"] as TransactionStatus[],
};

/**
 * A failed or cancelled transaction that wasn't a real attempt: nobody paid
 * (a payment link visited, a checkout or prompt left to expire), the payer's
 * details were incomplete (a name), a cancellation, or one quietly made again
 * through the backup provider. The dashboard counts these as "others";
 * every other failure is a real one.
 */
export const isNonAttemptFailure = sql`(${transactions.status} in ('failed', 'cancelled') and (
    ${transactions.status} = 'cancelled'
    or coalesce(${transactions.cancelReason}, '') = ${REROUTED_REASON}
    or coalesce(${transactions.providerMessage}, '') ~* '(expire|abandon|didn''t approve|not approved|never paid|no payment|name)'
    or exists (select 1 from transaction_details d where d.transaction_id = "transactions"."id"
        and (lower(coalesce(d.provider_status, '')) in ('expired', 'abandoned') or lower(coalesce(d.yc_status, '')) in ('expired', 'abandoned')))
))`;

/** Paid into a customer's own Ghana account number (crediting stores the provider reference as SFA:<ref>) */
const isGhanaAccount = sql`exists (select 1 from transaction_details d where d.transaction_id = "transactions"."id" and d.provider_reference like 'SFA:%')`;

/**
 * What a search box term can mean: a reference, the customer (name either way
 * round, email, phone), the recipient or payer (name, account or phone
 * number, bank, email), a provider reference or an amount ("5000" finds
 * 5,000.00–5,000.99; "5,000.50" that exact amount). Phone and account numbers
 * match on their last 9 digits, so 0803… finds +234803….
 */
export function searchTerms(raw: string) {
    const term = raw.trim();
    const like = `%${escapeLike(term)}%`;
    const digits = term.replace(/\D/g, "");
    const numberish = /^[\d\s()+-]+$/.test(term) && digits.length >= 6;
    const numberLike = numberish ? `%${digits.slice(-9)}%` : like;
    const plain = term.replace(/,/g, "");
    const amount = /^\d+(\.\d{1,2})?$/.test(plain) ? Number(plain) : null;
    const amountStep = plain.includes(".") ? 0.01 : 1;
    return { like, numberLike, amount, amountStep };
}

/** Customers matching a term (for "who is it" in everyone's lists) */
const userMatches = (userCol: SQL, t: ReturnType<typeof searchTerms>) => sql`exists (select 1 from users u where u.id = ${userCol} and (
    u.email ilike ${t.like}
    or (coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) ilike ${t.like}
    or (coalesce(u.last_name, '') || ' ' || coalesce(u.first_name, '')) ilike ${t.like}
    or coalesce(u.phone_number, '') ilike ${t.numberLike}
    or coalesce(u.whatsapp_number, '') ilike ${t.numberLike}
))`;

const amountMatches = (col: SQL, t: ReturnType<typeof searchTerms>) =>
    t.amount === null ? sql`false` : sql`(${col} >= ${t.amount} and ${col} < ${t.amount + t.amountStep})`;

/** Transactions a search term matches */
export function transactionSearch(raw: string): SQL {
    const t = searchTerms(raw);
    return sql`(
        ${transactions.reference} ilike ${t.like}
        or coalesce(${transactions.payerName}, '') ilike ${t.like}
        or coalesce(${transactions.payerEmail}, '') ilike ${t.like}
        or coalesce(${transactions.payerPhone}, '') ilike ${t.numberLike}
        or coalesce(${transactions.narration}, '') ilike ${t.like}
        or ${amountMatches(sql`${transactions.amount}`, t)}
        or exists (select 1 from transaction_details d where d.transaction_id = "transactions"."id" and (
            coalesce(d.account_name, '') ilike ${t.like}
            or coalesce(d.account_number, '') ilike ${t.numberLike}
            or coalesce(d.momo_name, '') ilike ${t.like}
            or coalesce(d.momo_number, '') ilike ${t.numberLike}
            or coalesce(d.alipay_name, '') ilike ${t.like}
            or coalesce(d.alipay_no, '') ilike ${t.like}
            or coalesce(d.bank_name, '') ilike ${t.like}
            or coalesce(d.provider_reference, '') ilike ${t.like}
            or coalesce(d.yc_sequence_id, '') ilike ${t.like}
            or coalesce(d.bank_account_details::text, '') ilike ${t.like}
            or ${amountMatches(sql`d.from_amount`, t)}
        ))
        or ${userMatches(sql`"transactions"."user_id"`, t)}
    )`;
}

/** Deposits and withdrawals a search term matches */
export function walletEntrySearch(raw: string): SQL {
    const t = searchTerms(raw);
    return sql`(
        ${walletTransactions.reference} ilike ${t.like}
        or coalesce(${walletTransactions.paystackReference}, '') ilike ${t.like}
        or coalesce(${walletTransactions.description}, '') ilike ${t.like}
        or coalesce(${walletTransactions.recipientAccountName}, '') ilike ${t.like}
        or coalesce(${walletTransactions.recipientAccountNumber}, '') ilike ${t.numberLike}
        or coalesce(${walletTransactions.recipientBankName}, '') ilike ${t.like}
        or ${amountMatches(sql`${walletTransactions.amount}`, t)}
        or ${userMatches(sql`"wallet_transactions"."user_id"`, t)}
    )`;
}

/** Which transactions are of a kind; undefined for any kind */
function kindWhere(kind?: HistoryKind): SQL | undefined {
    switch (kind) {
        case undefined: return undefined;
        case "send": return sql`not ${isReceive} and ${transactions.detailType} <> 'exchange'`;
        case "receive": return isReceive;
        case "payment_link": return sql`${transactions.paymentLink} is not null`;
        case "ghana_account": return isGhanaAccount;
        case "top_up": return sql`coalesce(${transactions.purpose}, '') = 'top_up'`;
        case "other_receive": return sql`${isReceive} and ${transactions.paymentLink} is null and coalesce(${transactions.purpose}, '') <> 'top_up' and not ${isGhanaAccount}`;
        case "exchange": return sql`${transactions.detailType} = 'exchange'`;
        // Wallet entries only
        default: return sql`false`;
    }
}

/** The wallet entry types a kind covers: undefined for every type, empty for none */
function walletKinds(kind?: HistoryKind): Array<"funding" | "withdrawal"> | undefined {
    if (!kind) return undefined;
    if (kind === "deposit" || kind === "receive") return ["funding"];
    if (kind === "withdrawal") return ["withdrawal"];
    return [];
}

function listWhere(filter: TransactionListFilter): SQL | undefined {
    const where: SQL[] = [];
    const kind = kindWhere(filter.kind);
    if (kind) where.push(kind);
    if (filter.anyCurrency) where.push(sql`(${transactions.currency} = ${filter.anyCurrency} or ${transactions.fromCurrency} = ${filter.anyCurrency})`);
    if (filter.user) where.push(eq(transactions.user, filter.user));
    if (Array.isArray(filter.currency)) where.push(inArray(transactions.currency, filter.currency));
    else if (filter.currency) where.push(eq(transactions.currency, filter.currency));
    // The dashboard's outcomes: real failures, and failures that weren't real attempts ("others")
    if (filter.status === "failure") where.push(sql`${transactions.status} = 'failed' and not ${isNonAttemptFailure}`);
    else if (filter.status === "others") where.push(isNonAttemptFailure);
    else if (filter.status && STATUS_GROUPS[filter.status]) where.push(inArray(transactions.status, STATUS_GROUPS[filter.status]));
    else if (filter.status) where.push(eq(transactions.status, filter.status as TransactionStatus));
    if (filter.createdFrom) where.push(gte(transactions.createdAt, filter.createdFrom));
    if (filter.createdTo) where.push(lte(transactions.createdAt, filter.createdTo));
    if (filter.search) where.push(transactionSearch(filter.search));
    if (filter.hideFailedReceives) where.push(sql`not (${transactions.status} in ('failed', 'cancelled') and ${isReceive})`);
    // The user's own lists: a payment rerouted to the backup provider shows only as the backup's payment
    if (filter.hideFailedReceives) where.push(sql`coalesce(${transactions.cancelReason}, '') <> ${REROUTED_REASON}`);
    return where.length ? and(...where) : undefined;
}

class TransactionRepository {
    async create(data: NewTransaction, tx?: Executor): Promise<Transaction> {
        const { payer, ...rest } = data;
        const values = normaliseTimestamps({
            ...rest,
            currency: upper(rest.currency)!,
            fromCurrency: upper(rest.fromCurrency)!,
            lockedRateFromCurrency: upper(rest.lockedRateFromCurrency ?? undefined),
            lockedRateToCurrency: upper(rest.lockedRateToCurrency ?? undefined),
            payerName: payer?.name?.trim() || undefined,
            payerEmail: payer?.email?.trim().toLowerCase() || undefined,
            payerPhone: payer?.phone?.trim() || undefined,
        });
        const [row] = await exec(tx).insert(transactions).values(values).returning();
        return toTransaction(row);
    }

    async findById(id: string, tx?: Executor): Promise<Transaction | undefined> {
        if (!isUuid(id)) return undefined;
        const [row] = await exec(tx).select().from(transactions).where(eq(transactions.id, id)).limit(1);
        return row ? toTransaction(row) : undefined;
    }

    async findByReference(reference: string, paymentLinkId?: string): Promise<Transaction | undefined> {
        const where = paymentLinkId
            ? and(eq(transactions.reference, reference), eq(transactions.paymentLink, paymentLinkId))
            : eq(transactions.reference, reference);
        const [row] = await exec().select().from(transactions).where(where).limit(1);
        return row ? toTransaction(row) : undefined;
    }

    async findByReceiptToken(token: string): Promise<Transaction | undefined> {
        const [row] = await exec().select().from(transactions).where(eq(transactions.receiptToken, token)).limit(1);
        return row ? toTransaction(row) : undefined;
    }

    async update(id: string, patch: TransactionUpdate, tx?: Executor): Promise<Transaction | undefined> {
        if (!isUuid(id)) return undefined;
        const values = definedOnly(patch as Record<string, unknown>);
        if (!Object.keys(values).length) return this.findById(id, tx);
        const [row] = await exec(tx).update(transactions).set(values).where(eq(transactions.id, id)).returning();
        return row ? toTransaction(row) : undefined;
    }

    /**
     * Apply `patch` only while the status is still `expected`. Returns the
     * updated transaction, or undefined when another caller changed it first.
     */
    async updateIfStatus(id: string, expected: TransactionStatus, patch: TransactionUpdate, tx?: Executor): Promise<Transaction | undefined> {
        if (!isUuid(id)) return undefined;
        const [row] = await exec(tx)
            .update(transactions)
            .set(definedOnly(patch as Record<string, unknown>))
            .where(and(eq(transactions.id, id), eq(transactions.status, expected)))
            .returning();
        return row ? toTransaction(row) : undefined;
    }

    /** Lock the row for the rest of the transaction, only if it has `status` */
    async findByIdForUpdate(id: string, status: TransactionStatus, tx: Executor): Promise<Transaction | undefined> {
        if (!isUuid(id)) return undefined;
        const [row] = await tx
            .select()
            .from(transactions)
            .where(and(eq(transactions.id, id), eq(transactions.status, status)))
            .for("update")
            .limit(1);
        return row ? toTransaction(row) : undefined;
    }

    /** Sets the receipt token unless one is already set; returns the token now stored */
    async setReceiptTokenIfMissing(id: string, token: string): Promise<string | undefined> {
        const [row] = await exec()
            .update(transactions)
            .set({ receiptToken: token })
            .where(and(eq(transactions.id, id), isNull(transactions.receiptToken)))
            .returning({ receiptToken: transactions.receiptToken });
        if (row?.receiptToken) return row.receiptToken;
        return (await this.findById(id))?.receiptToken;
    }

    /** The user's transactions created since `since`, excluding `excludeStatuses` (daily limit) */
    /**
     * The user's transactions since `since` that use up their daily limit. Leaves
     * out `excludeStatuses`, and anything a provider has already reported as
     * failed, expired, refunded or cancelled even if our status hasn't caught up.
     */
    async listForLimit(userId: string, since: Date, excludeStatuses: TransactionStatus[]) {
        if (!isUuid(userId)) return [];
        const providerFailed = sql`lower(coalesce(${transactionDetails.ycStatus}, ${transactionDetails.ogStatus}, ${transactionDetails.providerStatus}, '')) in ('failed', 'expired', 'refunded', 'cancelled', 'rejected')`;
        const rows = await exec()
            .select({ ngnValue: transactions.ngnValue, amount: transactions.amount, currency: transactions.currency })
            .from(transactions)
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .where(and(
                eq(transactions.user, userId),
                gte(transactions.createdAt, since),
                notInArray(transactions.status, excludeStatuses),
                sql`not (${providerFailed})`,
            ));
        return rows.map((row) => stripNulls(row) as { ngnValue?: number; amount: number; currency: string });
    }

    /** Stuck provider transactions for the sweeper, oldest first */
    async listStale(detailType: DetailType, statuses: TransactionStatus[], initiatedBefore: Date, limit: number): Promise<Transaction[]> {
        const rows = await exec()
            .select()
            .from(transactions)
            .where(and(eq(transactions.detailType, detailType), inArray(transactions.status, statuses), lte(transactions.initiatedAt, initiatedBefore)))
            .orderBy(asc(transactions.initiatedAt))
            .limit(limit);
        return rows.map(toTransaction);
    }

    /** Of a kind and status, started since a moment (newest first) */
    async listSince(detailType: DetailType, statuses: TransactionStatus[], initiatedAfter: Date, limit: number): Promise<Transaction[]> {
        const rows = await exec()
            .select()
            .from(transactions)
            .where(and(eq(transactions.detailType, detailType), inArray(transactions.status, statuses), gte(transactions.initiatedAt, initiatedAfter)))
            .orderBy(desc(transactions.initiatedAt))
            .limit(limit);
        return rows.map(toTransaction);
    }

    async count(filter: { detailType?: DetailType; status?: TransactionStatus; createdFrom?: Date; createdTo?: Date } = {}): Promise<number> {
        const where: SQL[] = [];
        if (filter.detailType) where.push(eq(transactions.detailType, filter.detailType));
        if (filter.status) where.push(eq(transactions.status, filter.status));
        if (filter.createdFrom) where.push(gte(transactions.createdAt, filter.createdFrom));
        if (filter.createdTo) where.push(lte(transactions.createdAt, filter.createdTo));
        const [row] = await exec().select({ n: count() }).from(transactions).where(where.length ? and(...where) : undefined);
        return Number(row?.n ?? 0);
    }

    /** Move every transaction of `userId` in `from` to `to` */
    async moveStatusForUser(userId: string, from: TransactionStatus, to: TransactionStatus): Promise<number> {
        const rows = await exec()
            .update(transactions)
            .set({ status: to })
            .where(and(eq(transactions.user, userId), eq(transactions.status, from)))
            .returning({ id: transactions.id });
        return rows.length;
    }

    /** How many transactions the user created since `since` (rate limiting) */
    async countCreatedSince(userId: string, since: Date): Promise<number> {
        if (!isUuid(userId)) return 0;
        const [row] = await exec()
            .select({ n: count() })
            .from(transactions)
            // Ones that failed or were cancelled (a payer who never paid, a refused payout) don't count
            .where(and(eq(transactions.user, userId), gte(transactions.createdAt, since), notInArray(transactions.status, ['failed', 'cancelled', 'expired'] as any)));
        return Number(row?.n ?? 0);
    }

    /** Whether the user has an open transaction with the same amount and currencies since `since` */
    async hasSimilarSince(
        userId: string,
        match: { amount: number; fromCurrency: string; currency: string; statuses: TransactionStatus[] },
        since: Date
    ): Promise<boolean> {
        if (!isUuid(userId) || !Number.isFinite(match.amount)) return false;
        const [row] = await exec()
            .select({ id: transactions.id })
            .from(transactions)
            .where(
                and(
                    eq(transactions.user, userId),
                    eq(transactions.amount, match.amount),
                    eq(transactions.fromCurrency, match.fromCurrency),
                    eq(transactions.currency, match.currency),
                    inArray(transactions.status, match.statuses),
                    gte(transactions.createdAt, since)
                )
            )
            .limit(1);
        return !!row;
    }

    // ───────────── Payment links ─────────────

    /** Completed payments per link: how many and how much */
    async paymentLinkStats(linkIds: string[]): Promise<Map<string, { paid: number; totalPaid: number }>> {
        const ids = linkIds.filter(isUuid);
        if (!ids.length) return new Map();
        const rows = await exec()
            .select({
                link: transactions.paymentLink,
                paid: count(),
                totalPaid: sql<string>`coalesce(sum(${transactions.amount}), 0)`,
            })
            .from(transactions)
            .where(and(inArray(transactions.paymentLink, ids), eq(transactions.status, TRANSACTION_STATUS.COMPLETED as TransactionStatus)))
            .groupBy(transactions.paymentLink);
        return new Map(rows.map((row) => [row.link!, { paid: Number(row.paid), totalPaid: toNumber(row.totalPaid) }]));
    }

    async hasCompletedPaymentForLink(linkId: string): Promise<boolean> {
        const [row] = await exec()
            .select({ id: transactions.id })
            .from(transactions)
            .where(and(eq(transactions.paymentLink, linkId), eq(transactions.status, TRANSACTION_STATUS.COMPLETED as TransactionStatus)))
            .limit(1);
        return !!row;
    }

    async countForLink(linkId: string, statuses: TransactionStatus[], createdSince: Date): Promise<number> {
        const [row] = await exec()
            .select({ n: count() })
            .from(transactions)
            .where(and(eq(transactions.paymentLink, linkId), inArray(transactions.status, statuses), gte(transactions.createdAt, createdSince)));
        return Number(row?.n ?? 0);
    }

    // ───────────── Views (transaction + details + owner) ─────────────

    /** Transactions with their detail and owner, as the API returns them */
    async toViews(rows: Transaction[], tx?: Executor): Promise<TransactionView[]> {
        if (!rows.length) return [];
        const ids = rows.map((row) => row.id);
        const ownerIds = [...new Set(rows.map((row) => row.user))];
        const linkIds = [...new Set(rows.map((row) => row.paymentLink).filter((v): v is string => !!v))];
        const [detailRows, ownerRows, linkRows] = await Promise.all([
            exec(tx).select().from(transactionDetails).where(inArray(transactionDetails.transactionId, ids)),
            exec(tx).select().from(users).where(inArray(users.id, ownerIds)),
            linkIds.length ? exec(tx).select({ id: paymentLinks.id, title: paymentLinks.title, slug: paymentLinks.slug }).from(paymentLinks).where(inArray(paymentLinks.id, linkIds)) : Promise.resolve([] as Array<{ id: string; title: string | null; slug: string }>),
        ]);
        const details = new Map(detailRows.map((row) => [row.transactionId, stripNulls(row) as TransactionDetail]));
        const owners = new Map<string, PublicUser>(ownerRows.map((row) => [row.id, toPublicUser(toUser(row))]));
        // What a payment link was for, so receipts and details can say it
        const linkTitles = new Map(linkRows.map((l) => [l.id, l.title]));
        const linkSlugs = new Map(linkRows.map((l) => [l.id, l.slug]));
        return rows.map((row) => ({
            ...row,
            user: owners.get(row.user) ?? row.user,
            details: details.get(row.id),
            ...(row.paymentLink && linkTitles.get(row.paymentLink) ? { paymentLinkTitle: linkTitles.get(row.paymentLink) } : {}),
            // Which link it came through (admins see it on the transaction)
            ...(row.paymentLink && linkSlugs.get(row.paymentLink) ? { paymentLinkSlug: linkSlugs.get(row.paymentLink) } : {}),
        }));
    }

    async findViewById(id: string, tx?: Executor): Promise<TransactionView | undefined> {
        const transaction = await this.findById(id, tx);
        if (!transaction) return undefined;
        const [view] = await this.toViews([transaction], tx);
        return view;
    }

    /** Newest first, with details and owner */
    async paginateViews(filter: TransactionListFilter, request: PageRequest): Promise<Paginated<TransactionView>> {
        const window = pageWindow(request);
        const where = listWhere(filter);
        const [rows, [{ n }]] = await Promise.all([
            exec().select().from(transactions).where(where).orderBy(desc(transactions.createdAt), desc(transactions.id)).limit(window.limit).offset(window.offset),
            exec().select({ n: count() }).from(transactions).where(where),
        ]);
        return toPage(await this.toViews(rows.map(toTransaction)), Number(n), window);
    }

    /**
     * A user's transaction history in one list, newest first: their transactions
     * plus the bank transfers into their wallet (fundings not tied to a
     * transaction; a GHS top-up's funding is already its transaction). Both are
     * paged together in the database, so every page is complete and in order.
     */
    /**
     * Transactions and bank deposits into wallets, newest first, in one list.
     * With `user`, only theirs; without it (admins), everyone's, each row
     * carrying its owner.
     */
    async paginateHistory(filter: TransactionListFilter, request: PageRequest): Promise<Paginated<HistoryRow>> {
        const window = pageWindow(request);
        if (filter.user !== undefined && !isUuid(filter.user)) return toPage([], 0, window);

        // Deposits into wallets and withdrawals to the user's bank
        const types = walletKinds(filter.kind) ?? ["funding", "withdrawal"];
        const fundingWhere: SQL[] = [
            types.length ? inArray(walletTransactions.type, types) : sql`false`,
            isNull(walletTransactions.transactionId),
        ];
        if (filter.anyCurrency) fundingWhere.push(inArray(walletTransactions.wallet, exec().select({ id: wallets.id }).from(wallets).where(eq(wallets.currency, filter.anyCurrency as any))));
        if (filter.user) fundingWhere.push(eq(walletTransactions.user, filter.user));
        const statuses = fundingStatuses(filter.status);
        if (statuses) fundingWhere.push(statuses.length ? inArray(walletTransactions.status, statuses) : sql`false`);
        if (filter.createdFrom) fundingWhere.push(gte(walletTransactions.createdAt, filter.createdFrom));
        if (filter.createdTo) fundingWhere.push(lte(walletTransactions.createdAt, filter.createdTo));
        if (filter.search) fundingWhere.push(walletEntrySearch(filter.search));
        const fundings = and(...fundingWhere);
        const own = listWhere(filter);

        const page = await exec()
            .select({ kind: sql<string>`'transaction'`.as("kind"), id: transactions.id, createdAt: transactions.createdAt })
            .from(transactions)
            .where(own)
            .unionAll(
                exec()
                    .select({ kind: sql<string>`'funding'`.as("kind"), id: walletTransactions.id, createdAt: walletTransactions.createdAt })
                    .from(walletTransactions)
                    .where(fundings)
            )
            .orderBy(sql`created_at desc`, sql`id desc`)
            .limit(window.limit)
            .offset(window.offset);

        const transactionIds = page.filter((r) => r.kind === "transaction").map((r) => r.id);
        const fundingIds = page.filter((r) => r.kind === "funding").map((r) => r.id);
        const [[{ n: transactionCount }], [{ n: fundingCount }], transactionRows, fundingRows] = await Promise.all([
            exec().select({ n: count() }).from(transactions).where(own),
            exec().select({ n: count() }).from(walletTransactions).where(fundings),
            transactionIds.length ? exec().select().from(transactions).where(inArray(transactions.id, transactionIds)) : Promise.resolve([]),
            fundingIds.length ? exec().select().from(walletTransactions).where(inArray(walletTransactions.id, fundingIds)) : Promise.resolve([]),
        ]);
        const balances = await walletBalancesFor(transactionIds);
        const views = new Map((await this.toViews(transactionRows.map(toTransaction))).map((v) => [
            v.id,
            (balances.has(v.id) ? { ...v, walletBalances: balances.get(v.id) } : v) as HistoryRow,
        ]));
        // Everyone's list: say whose deposit each one is
        const fundingOwners = !filter.user && fundingRows.length
            ? new Map((await exec().select().from(users).where(inArray(users.id, [...new Set(fundingRows.map((r) => r.user))]))).map((row) => [row.id, toPublicUser(toUser(row))]))
            : null;
        const funded = new Map(fundingRows.map((row) => {
            const entry = stripNulls(row) as WalletTransaction;
            const view = row.type === "withdrawal" ? withdrawalAsRow(entry) : fundingAsRow(entry);
            return [row.id, fundingOwners ? { ...view, user: fundingOwners.get(row.user) ?? row.user } as HistoryRow : view];
        }));
        const rows = page
            .map((r) => (r.kind === "transaction" ? views.get(r.id) : funded.get(r.id)))
            .filter((row): row is HistoryRow => !!row);
        return toPage(rows, Number(transactionCount) + Number(fundingCount), window);
    }

    /** Credited GHS receipts at Fincra, completed between `since` and `before`, that have no conversion */
    async listFincraGhsReceiptsWithoutConversion(since: Date, before: Date): Promise<Array<{ id: string; reference: string }>> {
        return exec()
            .select({ id: transactions.id, reference: transactions.reference })
            .from(transactions)
            .leftJoin(fxConversions, eq(fxConversions.transactionId, transactions.id))
            .where(and(
                eq(transactions.detailType, "fincra"),
                // GHS, and the other currencies Fincra collects (KES, XOF…)
                ne(transactions.fromCurrency, "NGN"),
                eq(transactions.currency, "NGN"),
                eq(transactions.status, "completed"),
                gte(transactions.completedAt, since),
                lte(transactions.completedAt, before),
                isNull(fxConversions.id),
            ))
            .limit(50);
    }

    /** Admin: the latest GHS receipts at Fincra with their conversion, newest first */
    async listFincraGhsReceipts(limit = 50) {
        const rows = await exec()
            .select({
                id: transactions.id,
                reference: transactions.reference,
                status: transactions.status,
                amount: transactions.amount,
                currency: transactions.fromCurrency,
                createdAt: transactions.createdAt,
                completedAt: transactions.completedAt,
                purpose: transactions.purpose,
                firstName: users.firstName,
                lastName: users.lastName,
                email: users.email,
                creditedNgn: transactionDetails.fromAmount,
                providerStatus: transactionDetails.providerStatus,
                conversion: fxConversions,
            })
            .from(transactions)
            .leftJoin(users, eq(users.id, transactions.user))
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .leftJoin(fxConversions, eq(fxConversions.transactionId, transactions.id))
            .where(and(eq(transactions.detailType, "fincra"), ne(transactions.fromCurrency, "NGN"), eq(transactions.currency, "NGN")))
            .orderBy(desc(transactions.createdAt))
            .limit(Math.min(Math.max(limit, 1), 200));
        return rows.map(({ conversion, ...row }) => ({
            ...stripNulls(row),
            amount: toNumber(row.amount),
            creditedNgn: row.creditedNgn === null ? null : toNumber(row.creditedNgn),
            conversion: conversion ? stripNulls(conversion) : null,
        }));
    }

    /** Latest transactions with a few owner fields (admin dashboard) */
    /**
     * Dashboard totals. The NGN/GHS equivalent of a transaction is the detail's
     * fromAmount (else amount) when it was paid from NGN/GHS, the amount when it
     * pays out in NGN/GHS, and 0 otherwise.
     */
    async dashboardTotals(statuses?: TransactionStatus[], range: { from?: Date; to?: Date } = {}): Promise<{ count: number; total: number }> {
        const where: SQL[] = [];
        if (statuses?.length) where.push(inArray(transactions.status, statuses));
        if (range.from) where.push(gte(transactions.createdAt, range.from));
        if (range.to) where.push(lte(transactions.createdAt, range.to));
        const normalised = sql<string>`coalesce(sum(case
            when ${transactions.fromCurrency} in ('NGN', 'GHS') then coalesce(${transactionDetails.fromAmount}, ${transactions.amount})
            when ${transactions.currency} in ('NGN', 'GHS') then ${transactions.amount}
            else 0 end), 0)`;
        const [row] = await exec()
            .select({ n: count(), total: normalised })
            .from(transactions)
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .where(where.length ? and(...where) : undefined);
        return { count: Number(row?.n ?? 0), total: toNumber(row?.total) };
    }
}

export const transactionRepository = new TransactionRepository();
export default transactionRepository;
