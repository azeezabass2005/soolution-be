import axios from "axios";
import { asc, desc, sql, type SQL } from "drizzle-orm";
import { usdRateDays } from "../db/schema";
import { exec } from "../repositories/utils";
import platformSettingsService from "./platform-settings.service";
import ycRateService from "./yc-rate.service";
import logger from "../utils/logger.utils";

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A date's day in Lagos (YYYY-MM-DD) */
export const lagosDay = (d: Date | string = new Date()) =>
    new Date(new Date(d).getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * The USD rate of each day, so admin figures in USD use the rate of the day
 * the money moved and never change when today's rate does.
 *
 * The rate is what we pay for 1 USD: our own buy rate when we set one, else
 * YellowCard's. A day's rate is kept once recorded; an admin changing our own
 * rate replaces that day's.
 */
class UsdRatesService {
    private cache: { at: number; days: Array<{ day: string; rate: number }> } | null = null;

    /** Naira per USD right now, and where it comes from */
    async current(): Promise<{ rate: number; source: "ours" | "yellowcard" } | null> {
        const pricing = await platformSettingsService.getPricing();
        if (pricing.usd?.mode === "ours" && pricing.usd.buyNgn > 0) return { rate: pricing.usd.buyNgn, source: "ours" };
        try {
            const buy = Number((await ycRateService.usdQuotes()).get("NGN")?.buy);
            return buy > 0 ? { rate: buy, source: "yellowcard" } : null;
        } catch {
            return null;
        }
    }

    /** Records today's rate if it isn't yet (run by the sweeper); `replace` when an admin changed our rate */
    async recordToday(replace = false): Promise<void> {
        const now = await this.current();
        if (!now) return;
        const values = { day: lagosDay(), ngnPerUsd: now.rate, source: now.source };
        const query = exec().insert(usdRateDays).values(values);
        await (replace
            ? query.onConflictDoUpdate({ target: usdRateDays.day, set: { ngnPerUsd: now.rate, source: now.source, updatedAt: new Date() } })
            : query.onConflictDoNothing());
        this.cache = null;
        if (replace) logger.info("USD rate for today replaced", { day: values.day, ngnPerUsd: now.rate, source: now.source });
    }

    /**
     * Fills the days before we started recording a rate, back to the first
     * money movement, so old figures in USD use their own day's rate instead
     * of the first one recorded. Each is the published market rate for that
     * day, moved by the gap between the market and our rate on the first day
     * we recorded (our rate runs above the market's). Kept once filled; a few
     * weeks per run (run by the sweeper).
     */
    async backfill(maxDays = 31): Promise<number> {
        const recorded = await exec().select().from(usdRateDays).orderBy(asc(usdRateDays.day));
        const anchor = recorded.find((r) => r.source !== "market");
        if (!anchor) return 0;
        const result: any = await exec().execute(sql`select least(
            (select min(created_at) from transactions),
            (select min(created_at) from wallet_transactions)
        ) as at`);
        const firstAt = ((result?.rows ?? result) as Array<{ at: Date | string | null }>)[0]?.at;
        if (!firstAt) return 0;
        const have = new Set(recorded.map((r) => r.day));
        const missing: string[] = [];
        for (let d = lagosDay(firstAt); d < anchor.day && missing.length < maxDays; d = nextDay(d)) {
            if (!have.has(d)) missing.push(d);
        }
        if (!missing.length) return 0;
        const anchorMarket = await marketNgnPerUsd(anchor.day);
        if (!anchorMarket) return 0;
        const gap = Number(anchor.ngnPerUsd) / anchorMarket;
        let filled = 0;
        for (const day of missing) {
            const market = await marketNgnPerUsd(day);
            if (!market) continue;
            await exec().insert(usdRateDays).values({ day, ngnPerUsd: r2(market * gap), source: "market" }).onConflictDoNothing();
            filled += 1;
        }
        if (filled) {
            this.cache = null;
            logger.info("USD rates filled in for days before recording began", { filled, from: missing[0], to: missing[missing.length - 1], gap: Math.round(gap * 10_000) / 10_000 });
        }
        return filled;
    }

    private async days() {
        if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.days;
        const rows = await exec().select().from(usdRateDays).orderBy(asc(usdRateDays.day));
        this.cache = { at: Date.now(), days: rows.map((r) => ({ day: r.day, rate: Number(r.ngnPerUsd) })) };
        return this.cache.days;
    }

    /**
     * A function giving each date's rate: that day's, else the nearest earlier
     * day's, else (before anything was recorded) the first recorded, else now.
     */
    async rateOf(): Promise<(at: Date | string) => number> {
        const days = await this.days();
        const fallback = days[0]?.rate ?? (await this.current())?.rate ?? 0;
        return (at) => {
            const day = lagosDay(at);
            let rate = fallback;
            for (const d of days) {
                if (d.day > day) break;
                rate = d.rate;
            }
            return rate;
        };
    }

    /** An amount in naira, in USD at the rate of its day */
    async toUsd(): Promise<(ngn: number, at: Date | string) => number> {
        const rateOf = await this.rateOf();
        return (ngn, at) => {
            const rate = rateOf(at);
            return rate > 0 ? ngn / rate : 0;
        };
    }

    /** SQL: a naira amount in USD at the rate of the day it moved (for sums in queries) */
    usdSql(ngn: SQL, at: SQL): SQL {
        return sql`(${ngn}) / nullif(coalesce(
            (select d.ngn_per_usd from usd_rate_days d where d.day <= to_char((${at}) at time zone 'Africa/Lagos', 'YYYY-MM-DD') order by d.day desc limit 1),
            (select d.ngn_per_usd from usd_rate_days d order by d.day asc limit 1)
        ), 0)`;
    }

    /** The latest recorded day's rate (what "today" shows) */
    async latest(): Promise<number | null> {
        const [row] = await exec().select().from(usdRateDays).orderBy(desc(usdRateDays.day)).limit(1);
        return row ? Number(row.ngnPerUsd) : null;
    }
}

/** The day after a YYYY-MM-DD day */
const nextDay = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * The published market naira per USD for a day (a free daily rates file, no
 * key; nothing about us is sent). null when that day isn't available.
 */
async function marketNgnPerUsd(day: string): Promise<number | null> {
    const urls = [
        `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${day}/v1/currencies/usd.min.json`,
        `https://${day}.currency-api.pages.dev/v1/currencies/usd.min.json`,
    ];
    for (const url of urls) {
        try {
            const res = await axios.get(url, { timeout: 10_000 });
            const rate = Number(res.data?.usd?.ngn);
            if (rate > 0 && isFinite(rate)) return rate;
        } catch {
            // Try the mirror
        }
    }
    return null;
}

export const round2 = r2;
export default new UsdRatesService();
