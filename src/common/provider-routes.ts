import { FINCRA_EXTRA_COLLECT_CURRENCIES, YC_CURRENCIES } from "./constant";

/**
 * Which payment provider moves each currency, each way. The admin picks a
 * main provider (and optionally a backup) per currency, or per country for
 * the shared CFA currencies; anything not set keeps today's route.
 *
 * Stored on the operations settings (`operations.routes`) as
 *   { "send:KES": { main: "fincra", backup: "yellowcard" }, "receive:XOF-BF": { main: "yellowcard" } }
 */

export const PROVIDERS = ["yellowcard", "fincra", "ogateway", "spotflow"] as const;
export type Provider = (typeof PROVIDERS)[number];
export type Direction = "send" | "receive";

/**
 * Short codes for providers wherever they leave the server or name a stored
 * key (routes for the app, provider pricing "NGN-GHS@y"): customers and
 * non-super-admin staff never see partner names (provider-redaction), and a
 * code passes through untouched.
 */
export const PROVIDER_CODE: Record<Provider, string> = { yellowcard: "y", fincra: "f", ogateway: "o", spotflow: "s" };
const BY_CODE: Record<string, Provider> = { y: "yellowcard", f: "fincra", o: "ogateway", s: "spotflow" };
/** A provider from its code or its name; undefined for anything else */
export const toProvider = (value: unknown): Provider | undefined => {
    const v = String(value ?? "").trim().toLowerCase();
    if (BY_CODE[v]) return BY_CODE[v];
    return (PROVIDERS as readonly string[]).includes(v) ? (v as Provider) : undefined;
};

export const PROVIDER_LABELS: Record<Provider, string> = {
    yellowcard: "YellowCard",
    fincra: "Fincra",
    ogateway: "OGateway",
    spotflow: "Spotflow",
};

/**
 * What each integration in this codebase can do. A provider only shows as a
 * choice for a currency it's listed under here (and the server has its keys).
 */
export const CAPABILITIES: Record<Provider, Record<Direction, readonly string[]>> = {
    yellowcard: {
        send: YC_CURRENCIES.filter((c) => c !== "NGN"),
        receive: YC_CURRENCIES.filter((c) => c !== "NGN"),
    },
    fincra: {
        // Its payout docs: GHS, KES, UGX, TZS (mobile money and bank), XAF, XOF, ZMW, RWF (mobile money), ZAR (bank)
        send: ["GHS", "KES", "UGX", "TZS", "XAF", "XOF", "ZAR", "ZMW", "RWF"],
        // Its hosted checkout: GHS (mobile money), and these, converted to naira once paid.
        // XOF and XAF are one checkout each: the payer picks their country on Fincra's page.
        receive: ["GHS", ...FINCRA_EXTRA_COLLECT_CURRENCIES],
    },
    ogateway: {
        // Mobile money, from our prefunded GHS and KES wallets at OGateway
        send: ["GHS", "KES"],
        receive: ["GHS", "KES"],
    },
    spotflow: {
        // Its docs list no KES payouts yet, so it only receives: its hosted checkout,
        // mobile money (M-Pesa, Airtel). It doesn't exchange: the admin sets the rate and fee
        send: [],
        receive: ["KES"],
    },
};

export const supports = (provider: Provider, direction: Direction, currency: string) =>
    CAPABILITIES[provider][direction].includes(currency.toUpperCase());

/** Every currency some provider can move, each way */
export const routableCurrencies = (direction: Direction) =>
    [...new Set(PROVIDERS.flatMap((p) => CAPABILITIES[p][direction]))].sort();

/** Today's route, used when the admin hasn't chosen one: GHS through Fincra, the rest through YellowCard */
export const defaultProvider = (_direction: Direction, currency: string): Provider | null => {
    const c = currency.toUpperCase();
    if (c === "GHS") return "fincra";
    return (YC_CURRENCIES as readonly string[]).includes(c) && c !== "NGN" ? "yellowcard" : null;
};

export interface RouteChoice {
    main: Provider;
    backup?: Provider;
}
export type RoutesConfig = Record<string, RouteChoice>;

export class RoutesError extends Error {}

const KEY = /^(send|receive):([A-Z]{3})(-([A-Z]{2}))?$/;

export const routeKey = (direction: Direction, currency: string, country?: string | null) =>
    `${direction}:${currency.toUpperCase()}${country ? `-${country.toUpperCase()}` : ""}`;

/** Checks an admin's routes (throws RoutesError). `null` for a key removes it (back to the default). */
export function mergeRoutes(current: RoutesConfig, patch: unknown): RoutesConfig {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new RoutesError("Routes must be an object");
    const next: RoutesConfig = { ...current };
    for (const [rawKey, value] of Object.entries(patch as Record<string, unknown>)) {
        const key = rawKey.trim().replace(/^(send|receive)/i, (d) => d.toLowerCase()).replace(/:(.*)$/, (_, rest: string) => `:${rest.toUpperCase()}`);
        const m = KEY.exec(key);
        if (!m) throw new RoutesError(`${rawKey} isn't a route like "send:KES" or "receive:XOF-BF"`);
        const direction = m[1] as Direction;
        const currency = m[2];
        if (value === null) {
            delete next[key];
            continue;
        }
        const v = value as Partial<Record<"main" | "backup", unknown>>;
        const main = toProvider(v?.main) as Provider;
        if (!main) throw new RoutesError(`Pick a provider for ${key}`);
        if (!supports(main, direction, currency)) throw new RoutesError(`${PROVIDER_LABELS[main]} can't ${direction} ${currency}`);
        const backupRaw = v?.backup ? String(v.backup) : "";
        let backup: Provider | undefined;
        if (backupRaw) {
            backup = toProvider(backupRaw);
            if (!backup) throw new RoutesError(`Unknown backup provider for ${key}`);
            if (backup === main) throw new RoutesError(`The backup for ${key} must be a different provider`);
            if (!supports(backup, direction, currency)) throw new RoutesError(`${PROVIDER_LABELS[backup]} can't ${direction} ${currency}`);
        }
        next[key] = backup ? { main, backup } : { main };
    }
    return next;
}

/** The stored routes, dropping anything malformed or no longer supported */
export function cleanStoredRoutes(stored: unknown): RoutesConfig {
    const out: RoutesConfig = {};
    if (!stored || typeof stored !== "object") return out;
    for (const [key, value] of Object.entries(stored as Record<string, any>)) {
        const m = KEY.exec(key);
        if (!m || !value) continue;
        const direction = m[1] as Direction;
        const main = value.main as Provider;
        if (!PROVIDERS.includes(main) || !supports(main, direction, m[2])) continue;
        const backup = PROVIDERS.includes(value.backup) && value.backup !== main && supports(value.backup, direction, m[2]) ? (value.backup as Provider) : undefined;
        out[key] = backup ? { main, backup } : { main };
    }
    return out;
}

/**
 * The route for a payment: the country's own choice, else the currency's,
 * else today's default. `usable` says whether a provider can be used right
 * now (keys on the server): a main without keys swaps places with a backup
 * that has them.
 */
export function pickRoute(
    routes: RoutesConfig,
    direction: Direction,
    currency: string,
    country: string | null | undefined,
    usable: (p: Provider) => boolean = () => true,
): { main: Provider | null; backup: Provider | null; chosen: boolean } {
    const chosen = (country ? routes[routeKey(direction, currency, country)] : undefined) ?? routes[routeKey(direction, currency)];
    const fallback = defaultProvider(direction, currency);
    if (!chosen) return { main: fallback, backup: null, chosen: false };
    const ordered = [chosen.main, chosen.backup].filter((p): p is Provider => !!p && supports(p, direction, currency));
    if (!ordered.length) return { main: fallback, backup: null, chosen: true };
    // A provider without keys on this server gives way to one that has them (never blocks on its own)
    const ready = ordered.filter((p) => usable(p));
    const list = ready.length ? [...ready, ...ordered.filter((p) => !ready.includes(p))] : ordered;
    return { main: list[0], backup: list[1] ?? null, chosen: true };
}
