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

export const round2 = r2;
export default new UsdRatesService();
