import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import providerRoutesService from "./provider-routes.service";
import { moneyMoves, rateSamples, transactionDetails, transactions } from "../db/schema";
import { exec } from "../repositories/utils";
import platformSettingsService from "./platform-settings.service";
import ycRateService from "./yc-rate.service";
import ogatewayService from "./ogateway.service";
import usdRatesService from "./usd-rates.service";
import NotificationService from "../utils/notification.utils";
import { lagosClock, type MoneyMovementConfig } from "../common/operations";
import { OG_CURRENCIES } from "../common/constant";
import config from "../config/env.config";
import logger from "../utils/logger.utils";

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v) || 0;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How far back sends are looked at (older ones were settled by an earlier move or by hand) */
const LOOKBACK_MS = 7 * DAY;
const SAMPLES_KEPT_MS = 3 * DAY;

export type MoveMode = "volatile" | "batch" | "large" | "daily";
type Provider = "yellowcard" | "fincra" | "ogateway";

export interface PlanLine {
    provider: Provider;
    /** The wallet to fill: USD at YellowCard, NGN at Fincra, KES / GHS at OGateway */
    currency: string;
    /** In `currency` */
    amount: number;
    amountNgn: number;
    sends: number;
    note: string;
}

interface Send {
    id: string;
    provider: Provider;
    currency: string;
    amount: number;
    ngn: number;
    at: Date;
}

export interface Volatility {
    active: boolean;
    /** The biggest move seen in the window */
    worst: { key: string; percent: number } | null;
    windowMinutes: number;
}

/**
 * When money moves to the provider wallets that pay customers out, by the
 * modes the admin picked (Profit & Balances → When does money move?):
 *
 *   - Volatile market: rates moved at least X% within Y minutes. Money moves
 *     every Z minutes while that lasts, and the other modes wait (a fast
 *     market costs more than moving often).
 *   - Large volume: one send at or above the amount. That customer's money is
 *     moved for it (we don't keep that much at any provider).
 *   - Batch: enough smaller sends since the last move.
 *   - Daily: once a day at the closing time.
 *
 * Each time it's due, a move is recorded with how much each wallet needs (the
 * sends it covers, grouped by provider and currency) and the team is told.
 * OGateway's part (naira → KES / GHS between our wallets there) can run on
 * its own when switched on; YellowCard and Fincra are funded by a person
 * (there's no API for it), who marks the move done.
 */
class MoneyMovementService {
    private notifications = new NotificationService();
    private running = false;

    // ─────────────── Rates ───────────────

    /** Naira per unit right now: USD at YellowCard (USDT / USDC), and OGateway's own KES / GHS */
    async sampleRates(now = new Date()): Promise<number> {
        const rows: Array<{ key: string; ngnPer: number; at: Date }> = [];
        try {
            const quotes = await ycRateService.usdQuotes();
            const ngn = quotes.get("NGN")?.buy ?? 0;
            // YellowCard: only USD (what we hold there, as USDT / USDC) against the naira
            if (ngn > 0) rows.push({ key: "USD", ngnPer: ngn, at: now });
        } catch (error: any) {
            logger.debug("Money movement: YellowCard rates unavailable for sampling", { error: error?.message });
        }
        // OGateway's own rates, only while a route still uses it (it has stopped trading)
        if (config.OGATEWAY_API_KEY && (await providerRoutesService.inUse("ogateway"))) {
            for (const currency of OG_CURRENCIES) {
                try {
                    rows.push({ key: `${currency}@o`, ngnPer: await ogatewayService.ngnPerUnit(currency, "send"), at: now });
                } catch {
                    // No rate this time
                }
            }
        }
        const clean = rows.filter((r) => r.ngnPer > 0 && isFinite(r.ngnPer)).map((r) => ({ ...r, ngnPer: Math.round(r.ngnPer * 1e6) / 1e6 }));
        if (clean.length) await exec().insert(rateSamples).values(clean);
        await exec().delete(rateSamples).where(lt(rateSamples.at, new Date(now.getTime() - SAMPLES_KEPT_MS)));
        return clean.length;
    }

    /** Whether any rate moved at least `movePercent` within the window (latest against each earlier sample) */
    async volatility(cfg: MoneyMovementConfig["volatile"], now = new Date()): Promise<Volatility> {
        const since = new Date(now.getTime() - cfg.windowMinutes * MINUTE);
        const samples = await exec().select().from(rateSamples).where(gte(rateSamples.at, since)).orderBy(rateSamples.at);
        const byKey = new Map<string, number[]>();
        // USD at YellowCard and OGateway's currencies only (older samples of other YellowCard pairs are ignored)
        for (const s of samples) {
            if (s.key !== "USD" && !s.key.endsWith("@o")) continue;
            byKey.set(s.key, [...(byKey.get(s.key) ?? []), num(s.ngnPer)]);
        }
        let worst: Volatility["worst"] = null;
        for (const [key, values] of byKey) {
            if (values.length < 2) continue;
            const latest = values[values.length - 1];
            for (const earlier of values.slice(0, -1)) {
                if (!(earlier > 0)) continue;
                const percent = Math.abs((latest - earlier) / earlier) * 100;
                if (!worst || percent > worst.percent) worst = { key, percent: Math.round(percent * 1000) / 1000 };
            }
        }
        return { active: !!worst && worst.percent >= cfg.movePercent, worst, windowMinutes: cfg.windowMinutes };
    }

    // ─────────────── Sends ───────────────

    /** Sends paid out of our prefunded provider wallets since `since`, not yet covered by a move */
    private async uncoveredSends(since: Date): Promise<Send[]> {
        const covered = new Set(
            (await exec().select({ ids: moneyMoves.transactionIds }).from(moneyMoves).where(gte(moneyMoves.createdAt, new Date(since.getTime() - DAY))))
                .flatMap((m) => m.ids ?? []),
        );
        const rows = await exec()
            .select({
                id: transactions.id,
                provider: transactions.detailType,
                currency: transactions.currency,
                amount: transactions.amount,
                // What it cost us in naira: the provider's cost, else what the user paid less our fee
                ngn: sql<string>`coalesce(${transactionDetails.providerCost}, ${transactionDetails.fromAmount} - coalesce(${transactionDetails.feeAmount}, 0), ${transactions.ngnValue}, 0)`,
                at: transactions.createdAt,
            })
            .from(transactions)
            .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
            .where(and(
                eq(transactions.fromCurrency, "NGN"),
                sql`${transactions.currency} <> 'NGN'`,
                inArray(transactions.detailType, ["yellowcard", "fincra", "ogateway"] as any),
                inArray(transactions.status, ["pending", "processing", "awaiting_approval", "waiting_for_funds", "completed"] as any),
                gte(transactions.createdAt, since),
            ));
        return rows
            .filter((r) => !covered.has(r.id))
            .map((r) => ({ id: r.id, provider: r.provider as Provider, currency: String(r.currency), amount: num(r.amount), ngn: r2(num(r.ngn)), at: new Date(r.at) }));
    }

    /** How much each wallet needs for these sends, grouped by provider and the wallet they're paid from */
    async plan(sends: Send[]): Promise<PlanLine[]> {
        const ngnPerUsd = (await usdRatesService.current().catch(() => null))?.rate ?? 0;
        const groups = new Map<string, PlanLine>();
        for (const s of sends) {
            // YellowCard pays from our USD there, Fincra from its naira, OGateway from its KES / GHS wallets
            const wallet = s.provider === "yellowcard" ? "USD" : s.provider === "fincra" ? "NGN" : s.currency;
            const key = `${s.provider}:${wallet}`;
            const line = groups.get(key) ?? { provider: s.provider, currency: wallet, amount: 0, amountNgn: 0, sends: 0, note: "" };
            line.amountNgn = r2(line.amountNgn + s.ngn);
            line.amount = r2(line.amount + (wallet === "NGN" ? s.ngn : wallet === "USD" ? (ngnPerUsd > 0 ? s.ngn / ngnPerUsd : 0) : s.amount));
            line.sends += 1;
            groups.set(key, line);
        }
        const fmt = (n: number, c: string) => `${c === "NGN" ? "₦" : c === "USD" ? "$" : `${c} `}${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
        return [...groups.values()].map((l) => ({
            ...l,
            note: l.provider === "ogateway"
                ? `Convert about ${fmt(l.amountNgn, "NGN")} to ${fmt(l.amount, l.currency)} in our OGateway wallets (naira → ${l.currency})`
                : l.provider === "yellowcard"
                    ? `Fund YellowCard with ${fmt(l.amount, "USD")} (about ${fmt(l.amountNgn, "NGN")})`
                    : `Top up Fincra's naira wallet with ${fmt(l.amountNgn, "NGN")}`,
        }));
    }

    // ─────────────── Deciding ───────────────

    /**
     * Records the moves that are due now (run every few minutes by the
     * sweeper). Volatile market goes first and, while it's on, the rest wait.
     */
    async run(now = new Date()): Promise<Array<typeof moneyMoves.$inferSelect>> {
        if (this.running) return [];
        this.running = true;
        try {
            const { moneyMovement: cfg } = await platformSettingsService.getOperations();
            await this.sampleRates(now).catch((error: any) => logger.warn("Money movement: sampling rates failed", { error: error?.message }));
            const recent = await exec().select().from(moneyMoves).where(gte(moneyMoves.createdAt, new Date(now.getTime() - 2 * DAY))).orderBy(desc(moneyMoves.createdAt));
            const sends = await this.uncoveredSends(new Date(now.getTime() - LOOKBACK_MS));
            const created: Array<typeof moneyMoves.$inferSelect> = [];

            if (cfg.volatile.on) {
                const vol = await this.volatility(cfg.volatile, now);
                if (vol.active) {
                    const last = recent.find((m) => m.mode === "volatile");
                    if (sends.length && (!last || now.getTime() - new Date(last.createdAt).getTime() >= cfg.volatile.everyMinutes * MINUTE)) {
                        created.push(await this.record("volatile", `Rates are moving fast: ${vol.worst!.key.replace("@o", " (OGateway)")} moved ${vol.worst!.percent}% within ${cfg.volatile.windowMinutes} minutes. Moving every ${cfg.volatile.everyMinutes} minutes until it calms down.`, sends, cfg));
                    }
                    // A fast market overrides the other modes
                    return created;
                }
            }

            let left = sends;
            if (cfg.large.on) {
                for (const s of left.filter((x) => x.ngn >= cfg.large.minAmountNgn)) {
                    created.push(await this.record("large", `One send of ₦${s.ngn.toLocaleString("en-US", { maximumFractionDigits: 0 })} (${s.currency} ${s.amount.toLocaleString("en-US")}) is at or above ₦${cfg.large.minAmountNgn.toLocaleString("en-US")}: move this customer's money for it.`, [s], cfg));
                }
                left = left.filter((x) => x.ngn < cfg.large.minAmountNgn);
            }
            if (cfg.batch.on) {
                const small = left.filter((x) => x.ngn <= cfg.batch.maxAmountNgn);
                if (small.length >= cfg.batch.minCount) {
                    const total = small.reduce((sum, x) => sum + x.ngn, 0);
                    created.push(await this.record("batch", `${small.length} sends of up to ₦${cfg.batch.maxAmountNgn.toLocaleString("en-US")} each since the last move (₦${total.toLocaleString("en-US", { maximumFractionDigits: 0 })} in all).`, small, cfg));
                    left = left.filter((x) => !small.includes(x));
                }
            }
            if (cfg.daily.on) {
                const clock = lagosClock(now);
                const [hh, mm] = cfg.daily.time.split(":").map(Number);
                const doneToday = recent.some((m) => m.mode === "daily" && lagosClock(new Date(m.createdAt)).ymd === clock.ymd);
                if (clock.minutes >= hh * 60 + mm && !doneToday) {
                    created.push(await this.record("daily", left.length
                        ? `End of day: ${left.length} send${left.length === 1 ? "" : "s"} not yet covered by a move. Balance the wallets as the day's books close.`
                        : "End of day: nothing left to move; every send today was covered.", left, cfg));
                }
            }
            return created;
        } finally {
            this.running = false;
        }
    }

    /** Saves a move, does OGateway's part when that's switched on, and tells the team */
    private async record(mode: MoveMode, reason: string, sends: Send[], cfg: MoneyMovementConfig) {
        const plan = await this.plan(sends);
        const [move] = await exec().insert(moneyMoves).values({
            mode,
            reason,
            status: plan.length ? "due" : "done",
            plan: plan as unknown as Array<Record<string, unknown>>,
            transactionIds: sends.map((s) => s.id),
            ...(plan.length ? {} : { doneAt: new Date() }),
        }).returning();
        logger.info("Money movement: a move is due", { id: move.id, mode, sends: sends.length, plan: plan.map((p) => `${p.provider} ${p.currency} ${p.amount}`) });
        if (!plan.length) return move;

        let executed: Array<Record<string, unknown>> | null = null;
        if (cfg.autoConvert && plan.some((p) => p.provider === "ogateway")) {
            executed = await this.convertAtOGateway(plan.filter((p) => p.provider === "ogateway"));
            const allDone = plan.every((p) => p.provider === "ogateway") && executed.every((e) => e.ok);
            const [updated] = await exec().update(moneyMoves)
                .set({ executed, ...(allDone ? { status: "done" as const, doneAt: new Date() } : {}), updatedAt: new Date() })
                .where(eq(moneyMoves.id, move.id)).returning();
            Object.assign(move, updated);
        }

        const title = { volatile: "Volatile market", batch: "Batch", large: "Large volume", daily: "End of day" }[mode];
        const lines = plan.map((p) => {
            const auto = executed?.find((e) => e.currency === p.currency && p.provider === "ogateway");
            return `• ${p.note}${auto ? (auto.ok ? " (done automatically)" : ` (couldn't be done automatically: ${auto.reason})`) : ""}`;
        });
        Promise.resolve().then(() => this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
            title: `Move money now (${title})`,
            message: `${reason}\n\n${lines.join("\n")}\n\nMark it done under Profit & Balances → When does money move?`,
            type: "money.move",
            permission: "profit_balances",
            actionUrl: `${config.FRONTEND_URL}/dashboard/admin/insights`,
            buttonText: "See the move",
        } as any, config.ADMIN_PHONE_NUMBERS)).catch((error: any) => logger.warn("Money movement: alert failed", { error: error?.message }));
        return move;
    }

    /** Naira → KES / GHS between our OGateway wallets, for each line, when the naira wallet there can cover it */
    private async convertAtOGateway(lines: PlanLine[]): Promise<Array<Record<string, unknown>>> {
        const out: Array<Record<string, unknown>> = [];
        let naira: number | null = null;
        try {
            naira = (await ogatewayService.getBalances()).find((b) => b.currency === "NGN")?.available ?? 0;
        } catch (error: any) {
            return lines.map((l) => ({ provider: "ogateway", currency: l.currency, ok: false, reason: `OGateway's balance couldn't be read (${error?.message ?? "no answer"})` }));
        }
        for (const l of lines) {
            try {
                // Enough naira for the amount at today's rate, plus 2% for the rate moving and fees
                const ngnPerUnit = await ogatewayService.ngnPerUnit(l.currency, "send");
                const amount = Math.ceil(l.amount * ngnPerUnit * 1.02);
                if (!(amount > 0)) {
                    out.push({ provider: "ogateway", currency: l.currency, ok: false, reason: "nothing to convert" });
                    continue;
                }
                if ((naira ?? 0) < amount) {
                    out.push({ provider: "ogateway", currency: l.currency, ok: false, reason: `OGateway's naira wallet has ₦${(naira ?? 0).toLocaleString("en-US")}; this needs ₦${amount.toLocaleString("en-US")}. Top it up first.` });
                    continue;
                }
                const result = await ogatewayService.convert({ source: "NGN", destination: l.currency, amount });
                naira = (naira ?? 0) - amount;
                out.push({ provider: "ogateway", currency: l.currency, ok: true, amountNgn: amount, received: result?.convertedAmount ?? null, at: new Date().toISOString() });
                logger.info("Money movement: converted at OGateway", { currency: l.currency, amountNgn: amount, received: result?.convertedAmount });
            } catch (error: any) {
                out.push({ provider: "ogateway", currency: l.currency, ok: false, reason: error?.message ?? "OGateway refused the conversion" });
                logger.warn("Money movement: OGateway conversion failed", { currency: l.currency, error: error?.message });
            }
        }
        return out;
    }

    // ─────────────── For the admin page ───────────────

    async overview() {
        const { moneyMovement: cfg } = await platformSettingsService.getOperations();
        const [moves, vol] = await Promise.all([
            exec().select().from(moneyMoves).orderBy(desc(moneyMoves.createdAt)).limit(30),
            this.volatility(cfg.volatile),
        ]);
        const waiting = await this.uncoveredSends(new Date(Date.now() - LOOKBACK_MS));
        return {
            settings: cfg,
            volatility: vol,
            waiting: { sends: waiting.length, ngn: r2(waiting.reduce((s, x) => s + x.ngn, 0)), plan: await this.plan(waiting) },
            moves,
        };
    }

    async decide(id: string, status: "done" | "dismissed", by: string) {
        const [row] = await exec().update(moneyMoves)
            .set({ status, doneAt: new Date(), doneBy: by, updatedAt: new Date() })
            .where(and(eq(moneyMoves.id, id), eq(moneyMoves.status, "due"))).returning();
        return row ?? null;
    }
}

export default new MoneyMovementService();
