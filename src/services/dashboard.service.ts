import { and, count, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import transactionRepository, { isNonAttemptFailure } from "../repositories/transaction.repository";
import userRepository from "../repositories/user.repository";
import { transactionDetails, transactions, walletTransactions } from "../db/schema";
import { exec } from "../repositories/utils";
import { DETAIL_TYPE, TRANSACTION_STATUS } from "../common/constant";
import type { TransactionStatus } from "../types/enums";
import type { DateRange } from "../utils/date-range.utils";
import usdRatesService from "./usd-rates.service";

const num = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/** Paid out by our team rather than a provider's API */
export const MANUAL_DETAIL_TYPES = [DETAIL_TYPE.ALIPAY, DETAIL_TYPE.WECHAT, DETAIL_TYPE.BANK_TRANSFER, DETAIL_TYPE.MOBILE_MONEY];

/** Not finished yet: waiting on the user, on us, or on a provider */
export const IN_PROGRESS_STATUSES = ["pending", "pending_input", "awaiting_confirmation", "awaiting_kyc_verification", "processing", "awaiting_approval", "waiting_for_funds"] as TransactionStatus[];

/** Naira in and out of user wallets, from the wallet ledger (successful NGN entries) */
export interface WalletFlows {
    /** Bank deposits into wallets */
    fundedNgn: number;
    /** Payments received (collections and payment links) and top-ups, credited as naira */
    receivedNgn: number;
    /** Sends paid from wallets */
    sentNgn: number;
    /** Withdrawals to Nigerian banks */
    paidOutNgn: number;
    counts: { funded: number; received: number; sent: number; paidOut: number };
    /** The same totals in USD, each amount at the rate of the day it moved */
    usd: { funded: number; received: number; sent: number; paidOut: number };
}

/** Admin dashboard metrics */
class DashboardService {
    /** Every successful NGN wallet movement in the window, by kind */
    async walletFlows(range: DateRange = {}): Promise<WalletFlows> {
        const wt = walletTransactions;
        const where: SQL[] = [eq(wt.status, "successful"), sql`coalesce(${wt.currency}, 'NGN') = 'NGN'`];
        if (range.from) where.push(gte(wt.createdAt, range.from));
        if (range.to) where.push(lte(wt.createdAt, range.to));
        const deposit = sql`${wt.type} = 'funding' and ${wt.transactionId} is null`;
        const credit = sql`${wt.type} = 'funding' and ${wt.transactionId} is not null`;
        const [row] = await exec()
            .select({
                funded: sql<string>`coalesce(sum(case when ${deposit} then ${wt.amount} end), 0)`,
                received: sql<string>`coalesce(sum(case when ${credit} then ${wt.amount} end), 0)`,
                sent: sql<string>`coalesce(sum(case when ${wt.type} = 'transfer' then ${wt.amount} end), 0)`,
                paidOut: sql<string>`coalesce(sum(case when ${wt.type} = 'withdrawal' then ${wt.amount} end), 0)`,
                fundedCount: sql<number>`count(*) filter (where ${deposit})`,
                receivedCount: sql<number>`count(*) filter (where ${credit})`,
                sentCount: sql<number>`count(*) filter (where ${wt.type} = 'transfer')`,
                paidOutCount: sql<number>`count(*) filter (where ${wt.type} = 'withdrawal')`,
                // The same in USD, each amount at the rate of the day it moved
                fundedUsd: sql<string>`coalesce(sum(case when ${deposit} then ${usdRatesService.usdSql(sql`${wt.amount}`, sql`${wt.createdAt}`)} end), 0)`,
                receivedUsd: sql<string>`coalesce(sum(case when ${credit} then ${usdRatesService.usdSql(sql`${wt.amount}`, sql`${wt.createdAt}`)} end), 0)`,
                sentUsd: sql<string>`coalesce(sum(case when ${wt.type} = 'transfer' then ${usdRatesService.usdSql(sql`${wt.amount}`, sql`${wt.createdAt}`)} end), 0)`,
                paidOutUsd: sql<string>`coalesce(sum(case when ${wt.type} = 'withdrawal' then ${usdRatesService.usdSql(sql`${wt.amount}`, sql`${wt.createdAt}`)} end), 0)`,
            })
            .from(wt)
            .where(and(...where));
        return {
            fundedNgn: num(row?.funded),
            receivedNgn: num(row?.received),
            sentNgn: num(row?.sent),
            paidOutNgn: num(row?.paidOut),
            counts: { funded: Number(row?.fundedCount ?? 0), received: Number(row?.receivedCount ?? 0), sent: Number(row?.sentCount ?? 0), paidOut: Number(row?.paidOutCount ?? 0) },
            usd: { funded: num(row?.fundedUsd), received: num(row?.receivedUsd), sent: num(row?.sentUsd), paidOut: num(row?.paidOutUsd) },
        };
    }

    /** Completed manual payments in the window: how many, and their naira value */
    async manualTotals(range: DateRange = {}) {
        const t = transactions;
        const where: SQL[] = [inArray(t.detailType, MANUAL_DETAIL_TYPES as any), eq(t.status, TRANSACTION_STATUS.COMPLETED as TransactionStatus)];
        if (range.from) where.push(gte(t.createdAt, range.from));
        if (range.to) where.push(lte(t.createdAt, range.to));
        // The naira the user paid (fromAmount) when they paid in naira, else the value booked against their limit
        const ngn = sql`case when ${t.fromCurrency} = 'NGN' then coalesce(${transactionDetails.fromAmount}, ${t.ngnValue}, 0) else coalesce(${t.ngnValue}, 0) end`;
        const [row] = await exec()
            .select({ n: count(), volume: sql<string>`coalesce(sum(${ngn}), 0)`, volumeUsd: sql<string>`coalesce(sum(${usdRatesService.usdSql(ngn, sql`${t.createdAt}`)}), 0)` })
            .from(t)
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, t.id))
            .where(and(...where));
        return { count: Number(row?.n ?? 0), volumeNgn: num(row?.volume), volumeUsd: num(row?.volumeUsd) };
    }

    /** Transactions not finished yet, right now (whatever dates are picked), and how many are manual */
    async pendingNow() {
        const [row] = await exec()
            .select({
                n: count(),
                manual: sql<number>`count(*) filter (where ${inArray(transactions.detailType, MANUAL_DETAIL_TYPES as any)})`,
                awaitingUs: sql<number>`count(*) filter (where ${transactions.status} = 'awaiting_confirmation')`,
            })
            .from(transactions)
            .where(inArray(transactions.status, IN_PROGRESS_STATUSES));
        return { count: Number(row?.n ?? 0), manual: Number(row?.manual ?? 0), awaitingConfirmation: Number(row?.awaitingUs ?? 0) };
    }

    /**
     * How transactions started in the range ended up: completed, still in
     * progress, failed after a real attempt, or others (nobody paid, details
     * incomplete, cancelled, rerouted to the backup provider). With shares of the total.
     */
    async outcomes(range: DateRange = {}) {
        const t = transactions;
        const where: SQL[] = [];
        if (range.from) where.push(gte(t.createdAt, range.from));
        if (range.to) where.push(lte(t.createdAt, range.to));
        const [row] = await exec()
            .select({
                total: count(),
                success: sql<number>`count(*) filter (where ${t.status} in ('completed', 'successful'))`,
                pending: sql<number>`count(*) filter (where ${inArray(t.status, IN_PROGRESS_STATUSES)})`,
                failure: sql<number>`count(*) filter (where ${t.status} = 'failed' and not ${isNonAttemptFailure})`,
            })
            .from(t)
            .where(where.length ? and(...where) : undefined);
        const total = Number(row?.total ?? 0);
        const success = Number(row?.success ?? 0);
        const pending = Number(row?.pending ?? 0);
        const failure = Number(row?.failure ?? 0);
        const others = Math.max(0, total - success - pending - failure);
        const pct = (n: number) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0);
        return {
            total,
            success: { count: success, percent: pct(success) },
            failure: { count: failure, percent: pct(failure) },
            pending: { count: pending, percent: pct(pending) },
            others: { count: others, percent: pct(others) },
        };
    }

    /**
     * The dashboard. With a range, everything except "pending" is for that
     * window (users who signed up in it, and of those how many are verified;
     * money that moved in it). Pending is always what's open right now.
     *
     * - flows: naira funded, received, sent and paid out through user wallets
     * - amountTransactedNgn: all four added up (the platform's volume, funding included)
     * - transactionsCount: how many of those movements, plus completed manual payments made outside the wallet
     * - manual: completed manual payments (count and naira value)
     * - pending: transactions still in progress now
     */
    async getAdminDashboard(range: DateRange = {}) {
        // Customers only (staff accounts left out), the same as Stats & Analytics
        const created = { createdFrom: range.from, createdTo: range.to, customersOnly: true };
        const [totalUsers, totalKYCVerified, totalTransacted, flows, manual, pending, recentTransactions, outsideWallet, outcomes] = await Promise.all([
            userRepository.count(created),
            // Verified identity (Tier 1+): a BVN check verifies without an application, so isKYCDone misses them
            userRepository.count({ verified: true, ...created }),
            // Unique users who have ever funded or received
            userRepository.count({ transacted: true, ...created }),
            this.walletFlows(range),
            this.manualTotals(range),
            this.pendingNow(),
            // The latest 10, deposits and withdrawals included (same rows as the transactions page)
            transactionRepository.paginateHistory({ createdFrom: range.from, createdTo: range.to }, { page: 1, limit: 10 }).then((p) => p.data),
            this.manualOutsideWallet(range),
            this.outcomes(range),
        ]);
        const c = flows.counts;
        const amountTransactedNgn = num(flows.fundedNgn + flows.receivedNgn + flows.sentNgn + flows.paidOutNgn);
        const amountTransactedUsd = num(flows.usd.funded + flows.usd.received + flows.usd.sent + flows.usd.paidOut);

        return {
            totalUsers,
            totalKYCVerified,
            totalTransacted,
            // Signed up → verified → transacted, each with its share of sign-ups
            funnel: {
                signedUp: totalUsers,
                kyc: totalKYCVerified,
                transacted: totalTransacted,
                kycPercent: totalUsers > 0 ? Math.round((totalKYCVerified / totalUsers) * 1000) / 10 : 0,
                transactedPercent: totalUsers > 0 ? Math.round((totalTransacted / totalUsers) * 1000) / 10 : 0,
            },
            flows,
            amountTransactedNgn,
            amountTransactedUsd,
            transactionsCount: c.funded + c.received + c.sent + c.paidOut + outsideWallet,
            manual,
            pending,
            outcomes,
            // Kept for older screens: the transaction volume, funding included
            totalAmountCompleted: amountTransactedNgn,
            totalTransactionsCompleted: c.funded + c.received + c.sent + c.paidOut + outsideWallet,
            pendingPayments: pending.awaitingConfirmation,
            recentTransactions,
        };
    }

    /** Completed manual payments the user paid for by bank transfer, not from their wallet (no wallet entry to count) */
    private async manualOutsideWallet(range: DateRange) {
        const t = transactions;
        const where: SQL[] = [
            inArray(t.detailType, MANUAL_DETAIL_TYPES as any),
            eq(t.status, TRANSACTION_STATUS.COMPLETED as TransactionStatus),
            isNull(walletTransactions.id),
        ];
        if (range.from) where.push(gte(t.createdAt, range.from));
        if (range.to) where.push(lte(t.createdAt, range.to));
        const [row] = await exec()
            .select({ n: count() })
            .from(t)
            .leftJoin(walletTransactions, eq(walletTransactions.transactionId, t.id))
            .where(and(...where));
        return Number(row?.n ?? 0);
    }
}

export default new DashboardService();
