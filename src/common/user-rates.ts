import { AsyncLocalStorage } from "async_hooks";

/**
 * A rate an admin set for one customer: their rate for sending to or receiving
 * from a country (or every country) moved by a percentage. The rate is naira
 * per unit of the other currency, so +2% on sends means they pay 2% more naira
 * per unit, and +2% on receives means they get 2% more naira per unit.
 */
export interface RateAdjustment {
    direction: "send" | "receive" | "both";
    /** A currency (KES), a country of one (XOF-TG), or "*" for every currency */
    market: string;
    /** −50 to +50 */
    percent: number;
}

const MARKET = /^(\*|[A-Z]{3,4}(-[A-Z]{2})?)$/;
export const MAX_ADJUSTMENT_PERCENT = 50;

export class RateAdjustmentError extends Error {}

/** Checks an admin's list; one entry per direction and market (a later one replaces an earlier one) */
export function cleanAdjustments(input: unknown): RateAdjustment[] {
    if (!Array.isArray(input)) throw new RateAdjustmentError("Rate changes must be a list");
    const out = new Map<string, RateAdjustment>();
    for (const raw of input) {
        const direction = String(raw?.direction ?? "");
        if (!["send", "receive", "both"].includes(direction)) throw new RateAdjustmentError("Choose send, receive or both");
        const market = String(raw?.market ?? "").trim().toUpperCase();
        if (!MARKET.test(market) || market.startsWith("NGN")) throw new RateAdjustmentError(`${raw?.market} isn't a currency or country`);
        const percent = Number(raw?.percent);
        if (!isFinite(percent) || percent === 0 || Math.abs(percent) > MAX_ADJUSTMENT_PERCENT) {
            throw new RateAdjustmentError(`The change must be between −${MAX_ADJUSTMENT_PERCENT}% and +${MAX_ADJUSTMENT_PERCENT}%, and not 0`);
        }
        out.set(`${direction}:${market}`, { direction: direction as RateAdjustment["direction"], market, percent: Math.round(percent * 100) / 100 });
    }
    return [...out.values()];
}

/**
 * The change that applies to one route: the most specific wins (the country,
 * then the currency, then every currency), and a send / receive one over "both".
 */
export function adjustmentFor(list: RateAdjustment[] | null | undefined, direction: "send" | "receive", currency: string, country?: string | null): number {
    if (!list?.length) return 0;
    const cur = currency.toUpperCase();
    const markets = [country ? `${cur}-${country.toUpperCase()}` : null, cur, "*"].filter(Boolean) as string[];
    for (const market of markets) {
        const exact = list.find((a) => a.market === market && a.direction === direction);
        if (exact) return exact.percent;
        const both = list.find((a) => a.market === market && a.direction === "both");
        if (both) return both.percent;
    }
    return 0;
}

const context = new AsyncLocalStorage<{ adjustments: RateAdjustment[] }>();

/** Runs `fn` with this customer's rate changes in effect for every price worked out inside it */
export function withUserRates<T>(adjustments: RateAdjustment[] | null | undefined, fn: () => T): T {
    return context.run({ adjustments: adjustments ?? [] }, fn);
}

/** The user's rate with their own change applied (the provider rate and the admin's buffer come first) */
export function adjustUserRate(rate: number, direction: "send" | "receive", currency: string, country?: string | null): number {
    const percent = adjustmentFor(context.getStore()?.adjustments, direction, currency, country);
    if (!percent || !(rate > 0)) return rate;
    const adjusted = Math.round(rate * (1 + percent / 100) * 1e6) / 1e6;
    return adjusted > 0 ? adjusted : rate;
}
