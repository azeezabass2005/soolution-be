import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import providerRoutesService from "./provider-routes.service";
import z from "zod";
import { accounts, fxConversions, payoutHolds, transactionDetails, transactions, treasuryExpenses, walletTransactions } from "../db/schema";
import { exec, isUuid } from "../repositories/utils";
import platformSettingsService from "./platform-settings.service";
import ycRateService from "./yc-rate.service";
import fincraService from "./fincra.service";
import ogatewayService from "./ogateway.service";
import yellowCardService from "./yellowcard.service";
import NotificationService from "../utils/notification.utils";
import { OG_CURRENCIES, SYSTEM_ACCOUNT_CODES } from "../common/constant";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import config from "../config/env.config";
import logger from "../utils/logger.utils";
import type { ProfitRow } from "./admin-profit.service";
import { attentionService } from "./attention.service";
import { hasPermission } from "../common/permissions";

const r2 = (n: number) => Math.round(n * 100) / 100;
const n = (v: unknown) => Number(v) || 0;
const ALERT_EVERY_MS = 6 * 60 * 60 * 1000;

const ZExpense = z.object({
    amountNgn: z.coerce.number({ invalid_type_error: "Enter the amount in naira" }).positive("Enter the amount in naira").max(100_000_000_000),
    category: z.string().trim().min(2, "Say what it was for").max(60),
    note: z.string().trim().max(300).optional().transform((v) => v || undefined),
    occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the day it happened"),
});

export interface LiquidityLine {
    provider: "yellowcard" | "fincra" | "ogateway";
    currency: string;
    /** What the provider says it holds now; null when it couldn't be reached */
    live: number | null;
    /** Payouts already on their way (or approved to go) that will come out of it */
    committedOut: number;
    /** Money already on its way in (collections and conversions not yet settled) */
    expectedIn: number;
    /** live − out + in: what's left once everything in motion settles */
    projected: number | null;
    /** The alert level (0 = none) */
    minimum: number;
    /** YellowCard: the naira it also holds (for the "move to Fincra" reminder) */
    ngnLive?: number | null;
    low: boolean;
}

/**
 * Treasury: revenue and net profit, the cost of moving money (expenses
 * admins record), whether provider balances can cover what's going out, and
 * the naira-per-USD used to show figures in USD.
 */
class TreasuryService {
    private notifications = new NotificationService();
    private lastAlert = new Map<string, number>();
    /** The provider balances, kept briefly (reading them asks the providers) */
    private linesCache: { at: number; lines: LiquidityLine[] } | null = null;

    private async cachedLines(): Promise<LiquidityLine[]> {
        if (this.linesCache && Date.now() - this.linesCache.at < 2 * 60_000) return this.linesCache.lines;
        const lines = await this.liquidity().catch(() => [] as LiquidityLine[]);
        this.linesCache = { at: Date.now(), lines };
        return lines;
    }

    /** Balances below their alert level right now (cached for 2 minutes); 0 when they can't be read */
    async lowLiquidityCount(): Promise<number> {
        return (await this.cachedLines()).filter((l) => l.low).length;
    }

    /** 1 when the naira at YellowCard is above the admin's limit and should move to Fincra for payouts */
    async yellowcardNgnToMove(): Promise<number> {
        const limit = (await platformSettingsService.getOperations()).liquidity.yellowcardNgnMoveAbove;
        if (!(limit > 0)) return 0;
        const yc = (await this.cachedLines()).find((l) => l.provider === "yellowcard");
        return yc?.ngnLive != null && yc.ngnLive > limit ? 1 : 0;
    }

    /** Receipts whose foreign currency is still at the provider, not yet turned into naira */
    async unconvertedCount(): Promise<number> {
        const [row] = await exec().select({ n: sql<number>`count(*)::int` }).from(fxConversions)
            .where(inArray(fxConversions.status, ["pending", "processing", "failed"] as any));
        return Number(row?.n ?? 0);
    }

    // ─────────────── Expenses ───────────────

    async addExpense(body: unknown, by: string) {
        const parsed = ZExpense.safeParse(body ?? {});
        if (!parsed.success) throw errorResponseMessage.createError(400, parsed.error.issues[0].message, ErrorSeverity.LOW);
        const [row] = await exec().insert(treasuryExpenses).values({ ...parsed.data, createdBy: by }).returning();
        logger.info("Treasury expense recorded", { id: row.id, by, amountNgn: parsed.data.amountNgn, category: parsed.data.category });
        return row;
    }

    async removeExpense(id: string, by: string) {
        if (!isUuid(id)) throw errorResponseMessage.resourceNotFound("Expense");
        const [row] = await exec().delete(treasuryExpenses).where(eq(treasuryExpenses.id, id)).returning();
        if (!row) throw errorResponseMessage.resourceNotFound("Expense");
        logger.info("Treasury expense removed", { id, by, amountNgn: row.amountNgn });
        return { id };
    }

    /** Expenses between two Lagos days (YYYY-MM-DD), newest first */
    async expenses(from?: string, to?: string) {
        return exec().select().from(treasuryExpenses)
            .where(and(from ? gte(treasuryExpenses.occurredOn, from) : undefined, to ? lte(treasuryExpenses.occurredOn, to) : undefined))
            .orderBy(desc(treasuryExpenses.occurredOn), desc(treasuryExpenses.createdAt))
            .limit(500);
    }

    /**
     * Revenue and profit from the profit rows, less recorded expenses. Only our
     * side counts as revenue; what providers charged is shown on its own:
     *   ourFees      = our part of the fees charged
     *   spread       = what we made on the rate
     *   revenue      = our fees + spread (what we keep per transaction)
     *   providerFees = the providers' charges, passed on to users (not ours)
     *   net          = revenue − the cost of moving money (expenses)
     * Transactions whose profit isn't known yet are left out (and counted).
     */
    summarize(rows: ProfitRow[], expensesNgn: number, usd?: { toUsd: (ngn: number, at: Date | string) => number; expensesUsd: number }) {
        let ourFees = 0, providerFees = 0, spread = 0, volume = 0, pending = 0;
        // In USD, each row at the rate of its own day (so past figures don't move with today's rate)
        let ourFeesUsd = 0, providerFeesUsd = 0, spreadUsd = 0, volumeUsd = 0;
        for (const r of rows) {
            if (r.profitNgn === null || r.spreadNgn === null) { pending += 1; continue; }
            const ours = r.profitNgn - r.spreadNgn;
            const theirs = r.feeNgn - ours;
            ourFees += ours;
            providerFees += theirs;
            spread += r.spreadNgn;
            volume += r.volumeNgn ?? 0;
            if (usd) {
                ourFeesUsd += usd.toUsd(ours, r.at);
                providerFeesUsd += usd.toUsd(theirs, r.at);
                spreadUsd += usd.toUsd(r.spreadNgn, r.at);
                volumeUsd += usd.toUsd(r.volumeNgn ?? 0, r.at);
            }
        }
        const revenue = r2(ourFees + spread);
        const revenueUsd = r2(ourFeesUsd + spreadUsd);
        return {
            ...(usd ? {
                usd: {
                    amountTransacted: r2(volumeUsd),
                    revenue: revenueUsd,
                    fees: r2(ourFeesUsd),
                    spread: r2(spreadUsd),
                    providerFees: r2(providerFeesUsd),
                    grossProfit: revenueUsd,
                    expenses: r2(usd.expensesUsd),
                    netProfit: r2(revenueUsd - usd.expensesUsd),
                },
            } : {}),
            amountTransactedNgn: r2(volume),
            revenueNgn: revenue,
            /** Our part of the fees only */
            feesNgn: r2(ourFees),
            spreadNgn: r2(spread),
            providerFeesNgn: r2(providerFees),
            grossProfitNgn: revenue,
            expensesNgn: r2(expensesNgn),
            netProfitNgn: r2(revenue - expensesNgn),
            notKnownYet: pending,
        };
    }

    // ─────────────── USD ───────────────

    /** Naira per USD for showing figures in USD: our selling rate when set, else YellowCard's */
    async ngnPerUsd(): Promise<{ rate: number | null; source: "ours" | "yellowcard" | null }> {
        const pricing = await platformSettingsService.getPricing();
        if (pricing.usd?.mode === "ours" && pricing.usd.sellNgn > 0) return { rate: pricing.usd.sellNgn, source: "ours" };
        try {
            const quotes = await ycRateService.usdQuotes();
            const ngn = quotes.get("NGN");
            return ngn ? { rate: ngn.sell, source: "yellowcard" } : { rate: null, source: null };
        } catch {
            return { rate: null, source: null };
        }
    }

    // ─────────────── Liquidity ───────────────

    async liquidity(): Promise<LiquidityLine[]> {
        const { liquidity } = await platformSettingsService.getOperations();
        const inProgress = ["pending", "processing", "awaiting_approval", "waiting_for_funds"];

        // YellowCard works in USD: sends are paid from our USD balance there and collections credit it.
        // What's in motion is in naira on our books, so it's turned into USD at the rate pricing uses.
        const [yc] = await exec()
            .select({
                out: sql<string>`coalesce(sum(case when ${transactions.fromCurrency} = 'NGN' then coalesce(${transactionDetails.fromAmount}, 0) - coalesce(${transactionDetails.feeAmount}, 0) end), 0)`,
                in: sql<string>`coalesce(sum(case when ${transactions.currency} = 'NGN' and ${transactions.fromCurrency} <> 'NGN' then coalesce(${transactionDetails.fromAmount}, 0) + coalesce(${transactionDetails.feeAmount}, 0) end), 0)`,
            })
            .from(transactions)
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .where(and(eq(transactions.detailType, "yellowcard" as any), inArray(transactions.status, inProgress as any)));
        let ycLive: number | null = null;
        let ycNgnLive: number | null = null;
        try {
            const account: any = await yellowCardService.getAccount();
            const list: any[] = Array.isArray(account?.accounts) ? account.accounts : Array.isArray(account?.balances) ? account.balances : [account];
            const row = (c: string) => list.find((a) => String(a?.currency || "").toUpperCase() === c);
            const amountOf = (r: any) => (r ? r2(n(r.available ?? r.availableBalance ?? r.balance)) : null);
            ycLive = amountOf(row("USD"));
            ycNgnLive = amountOf(row("NGN"));
        } catch (error: any) {
            logger.warn("Liquidity: YellowCard balance unavailable", { error: error?.message });
        }
        const ngnPerUsd = (await this.ngnPerUsd().catch(() => ({ rate: null }))).rate ?? 0;
        const toUsd = (ngn: number) => (ngnPerUsd > 0 ? r2(ngn / ngnPerUsd) : 0);
        const ycOut = toUsd(n(yc?.out));
        const ycIn = toUsd(n(yc?.in));

        // Fincra NGN pays withdrawals and GHS sends; GHS received is on its way to naira
        const [withdrawals] = await exec().select({ total: sql<string>`coalesce(sum(${walletTransactions.amount}), 0)` }).from(walletTransactions)
            .where(and(eq(walletTransactions.type, "withdrawal" as any), inArray(walletTransactions.status, ["pending", "processing"] as any)));
        // Fincra pays every currency it sends (GHS, KES, XOF…) from its naira balance
        const [ghsSends] = await exec().select({ total: sql<string>`coalesce(sum(coalesce(${transactionDetails.providerCost}, ${transactionDetails.fromAmount})), 0)` })
            .from(transactions).leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .where(and(eq(transactions.detailType, "fincra" as any), eq(transactions.fromCurrency, "NGN"), sql`${transactions.currency} <> 'NGN'`, inArray(transactions.status, inProgress as any)));
        const [converting] = await exec().select({ total: sql<string>`coalesce(sum(${fxConversions.bookedNgn}), 0)` }).from(fxConversions)
            .where(inArray(fxConversions.status, ["pending", "processing"]));
        let fincraLive: number | null = null;
        try {
            fincraLive = r2((await fincraService.getBalances()).find((b) => b.currency === "NGN")?.available ?? 0);
        } catch (error: any) {
            logger.warn("Liquidity: Fincra balance unavailable", { error: error?.message });
        }
        const fincraOut = r2(n(withdrawals?.total) + n(ghsSends?.total));
        const fincraIn = r2(n(converting?.total));

        const line = (provider: LiquidityLine["provider"], currency: string, live: number | null, out: number, inn: number, minimum: number): LiquidityLine => {
            const projected = live === null ? null : r2(live - out + inn);
            return { provider, currency, live, committedOut: out, expectedIn: inn, projected, minimum, low: minimum > 0 && projected !== null && projected < minimum };
        };
        // OGateway pays GHS and KES from our prefunded wallets there, and collections land in them
        const ogLines: LiquidityLine[] = [];
        // Only while a route still uses OGateway (it has stopped trading): no balance calls that can only fail
        if (config.OGATEWAY_API_KEY && (await providerRoutesService.inUse("ogateway"))) {
            let ogLive: Array<{ currency: string; available: number }> | null = null;
            try {
                ogLive = await ogatewayService.getBalances();
            } catch (error: any) {
                logger.warn("Liquidity: OGateway balance unavailable", { error: error?.message });
            }
            for (const currency of OG_CURRENCIES) {
                const [moving] = await exec()
                    .select({
                        out: sql<string>`coalesce(sum(case when ${transactions.fromCurrency} = 'NGN' then ${transactions.amount} end), 0)`,
                        in: sql<string>`coalesce(sum(case when ${transactions.currency} = 'NGN' then ${transactions.amount} end), 0)`,
                    })
                    .from(transactions)
                    .where(and(eq(transactions.detailType, "ogateway" as any), sql`(${transactions.currency} = ${currency} or ${transactions.fromCurrency} = ${currency})`, inArray(transactions.status, inProgress as any)));
                const live = ogLive ? r2(ogLive.find((b) => b.currency === currency)?.available ?? 0) : null;
                ogLines.push(line("ogateway", currency, live, r2(n(moving?.out)), r2(n(moving?.in)), 0));
            }
        }
        return [
            { ...line("yellowcard", "USD", ycLive, ycOut, ycIn, liquidity.yellowcardUsdMin), ngnLive: ycNgnLive },
            line("fincra", "NGN", fincraLive, fincraOut, fincraIn, liquidity.fincraNgnMin),
            ...ogLines,
        ];
    }

    /** Alerts the team about any balance running low (at most every 6 hours per balance); run by the sweeper */
    async checkLiquidity(): Promise<number> {
        const lines = await this.liquidity();
        this.linesCache = { at: Date.now(), lines };
        let alerted = 0;
        for (const l of lines.filter((x) => x.low)) {
            const key = `${l.provider}:${l.currency}`;
            if (Date.now() - (this.lastAlert.get(key) ?? 0) < ALERT_EVERY_MS) continue;
            this.lastAlert.set(key, Date.now());
            alerted += 1;
            const name = l.provider === "yellowcard" ? "YellowCard" : l.provider === "ogateway" ? "OGateway" : "Fincra";
            const fmt = (v: number) => `${l.currency} ${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
            await this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
                title: `${name} ${l.currency} balance is running low`,
                message: `${name} holds ${fmt(l.live ?? 0)}. After ${fmt(l.committedOut)} going out and ${fmt(l.expectedIn)} coming in, ${fmt(l.projected ?? 0)} is left, below the ${fmt(l.minimum)} alert level. Top it up before payouts start failing.`,
                type: "liquidity.low",
                permission: "profit_balances",
                actionUrl: `${config.FRONTEND_URL}/dashboard/admin/insights`,
                buttonText: "See balances",
            } as any, config.ADMIN_PHONE_NUMBERS).catch((error: any) => logger.warn("Liquidity alert failed", { error: error?.message }));
        }
        return alerted;
    }

    // ─────────────── Why the books differ ───────────────

    /**
     * Things we can measure that make a provider's live balance differ from
     * our books, in naira: payouts in flight (the provider may have taken the
     * money before confirming), deposits we couldn't match to a user
     * (suspense), held payouts, and GHS waiting to be converted.
     */
    async booksDifferenceReasons() {
        const codes = await exec().select({ code: accounts.code, balance: accounts.balance }).from(accounts)
            .where(sql`${accounts.code} like 'FINCRA_PAYOUT_INFLIGHT_%' or ${accounts.code} like 'YC_PAYMENT_INFLIGHT_%' or ${accounts.code} = ${SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN} or ${accounts.code} = ${SYSTEM_ACCOUNT_CODES.PAYSTACK_TRANSFER_INFLIGHT_NGN}`);
        const sum = (match: (code: string) => boolean) => r2(Math.abs(codes.filter((c) => match(c.code)).reduce((s, c) => s + n(c.balance), 0)));
        const [held] = await exec().select({ total: sql<string>`coalesce(sum(${payoutHolds.amountNgn}), 0)`, count: sql<number>`count(*)` }).from(payoutHolds)
            .where(inArray(payoutHolds.status, ["pending", "approving"] as any));
        const [converting] = await exec().select({ total: sql<string>`coalesce(sum(${fxConversions.bookedNgn}), 0)`, count: sql<number>`count(*)` }).from(fxConversions)
            .where(inArray(fxConversions.status, ["pending", "processing", "failed"]));
        return [
            { key: "payouts_in_flight", label: "Payouts on their way (taken by the provider, not yet confirmed to us)", amountNgn: sum((c) => c.startsWith("FINCRA_PAYOUT_INFLIGHT_") || c.startsWith("YC_PAYMENT_INFLIGHT_") || c === SYSTEM_ACCOUNT_CODES.PAYSTACK_TRANSFER_INFLIGHT_NGN) },
            { key: "suspense", label: "Deposits we couldn't match to a user (Technical → Suspense)", amountNgn: sum((c) => c === SYSTEM_ACCOUNT_CODES.SUSPENSE_NGN) },
            { key: "held", label: `Payouts waiting for approval (${Number(held?.count ?? 0)})`, amountNgn: r2(n(held?.total)) },
            { key: "converting", label: `GHS received, not yet converted to naira (${Number(converting?.count ?? 0)})`, amountNgn: r2(n(converting?.total)) },
        ].filter((r) => r.amountNgn > 0);
    }
}

const treasuryService = new TreasuryService();

// Admins who see balances get a red dot on the bell while any balance is below its alert level
attentionService.register(async (access): Promise<Record<string, number>> => {
    if (!hasPermission(access, "profit_balances")) return {};
    const [lowLiquidity, ycNgnToMove, unconverted] = await Promise.all([
        treasuryService.lowLiquidityCount(),
        treasuryService.yellowcardNgnToMove().catch(() => 0),
        treasuryService.unconvertedCount().catch(() => 0),
    ]);
    return { lowLiquidity, ycNgnToMove, unconverted };
});

export default treasuryService;
