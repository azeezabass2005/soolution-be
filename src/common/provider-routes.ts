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
        // KES both ways, mobile money (M-Pesa, Airtel): payouts from our KES balance there,
        // receives on its hosted checkout. It doesn't exchange: the admin sets the rate and fee
        send: ["KES"],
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

/**
 * The admin's switches for how a provider moves a currency (per route row:
 * direction, currency and, for the CFA francs, country): bank and mobile
 * money each on or off, and single mobile money networks off. Only what's
 * off is stored; a missing entry means everything is on.
 *
 * Stored on the operations settings (`operations.methodSwitches`) as
 *   { "receive:TZS@y": { momo: false }, "send:KES@f": { networksOff: ["Airtel Kenya"] } }
 * Networks are the names customers pick from ("Mpesa", "MTN Momo").
 */
export type PayMethod = "bank" | "momo";
export interface MethodSwitch {
    bank?: false;
    momo?: false;
    networksOff?: string[];
}
export type MethodSwitchesConfig = Record<string, MethodSwitch>;

const METHOD_KEY = /^(send|receive):([A-Z]{3})(-([A-Z]{2}))?@([a-z])$/;

export const methodKey = (direction: Direction, currency: string, country: string | null | undefined, provider: Provider) =>
    `${routeKey(direction, currency, country)}@${PROVIDER_CODE[provider]}`;

/** Only what's off, or null when everything is on */
const tidySwitch = (value: any): MethodSwitch | null => {
    const out: MethodSwitch = {};
    if (value?.bank === false) out.bank = false;
    if (value?.momo === false) out.momo = false;
    const networks = Array.isArray(value?.networksOff)
        ? [...new Set(value.networksOff.map((n: unknown) => String(n ?? "").replace(/\s+/g, " ").trim()).filter(Boolean))] as string[]
        : [];
    if (networks.length) out.networksOff = networks;
    return Object.keys(out).length ? out : null;
};

/** Checks an admin's switches (throws RoutesError). `null` for a key turns everything back on. */
export function mergeMethodSwitches(current: MethodSwitchesConfig, patch: unknown): MethodSwitchesConfig {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new RoutesError("Payment option switches must be an object");
    const next: MethodSwitchesConfig = { ...current };
    for (const [rawKey, value] of Object.entries(patch as Record<string, unknown>)) {
        const key = rawKey.trim();
        const m = METHOD_KEY.exec(key);
        if (!m) throw new RoutesError(`${rawKey} isn't a switch key like "send:KES@f"`);
        const provider = toProvider(m[5]);
        if (!provider) throw new RoutesError(`Unknown provider in ${rawKey}`);
        if (!supports(provider, m[1] as Direction, m[2])) throw new RoutesError(`${PROVIDER_LABELS[provider]} can't ${m[1]} ${m[2]}`);
        if (value === null) {
            delete next[key];
            continue;
        }
        if (typeof value !== "object" || Array.isArray(value)) throw new RoutesError(`The switches for ${key} must be an object`);
        const v = value as Record<string, unknown>;
        for (const field of ["bank", "momo"] as const) {
            if (v[field] !== undefined && typeof v[field] !== "boolean") throw new RoutesError(`${field} must be on or off`);
        }
        if (v.networksOff !== undefined) {
            if (!Array.isArray(v.networksOff)) throw new RoutesError("Networks that are off must be a list");
            if (v.networksOff.length > 20) throw new RoutesError("Up to 20 networks per route");
            if (v.networksOff.some((n) => typeof n !== "string" || !n.trim() || n.length > 60)) throw new RoutesError("Name each network that's off");
        }
        const tidy = tidySwitch(v);
        if (tidy) next[key] = tidy;
        else delete next[key];
    }
    return next;
}

/** The stored switches, dropping anything malformed */
export function cleanStoredMethodSwitches(stored: unknown): MethodSwitchesConfig {
    const out: MethodSwitchesConfig = {};
    if (!stored || typeof stored !== "object") return out;
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
        if (!METHOD_KEY.test(key)) continue;
        const tidy = tidySwitch(value);
        if (tidy) out[key] = tidy;
    }
    return out;
}

/** The switches for a payment: the country's own, else the currency's */
export function methodSwitchFor(
    switches: MethodSwitchesConfig | undefined,
    direction: Direction,
    currency: string,
    country: string | null | undefined,
    provider: Provider,
): MethodSwitch {
    const all = switches ?? {};
    return (country ? all[methodKey(direction, currency, country, provider)] : undefined) ?? all[methodKey(direction, currency, null, provider)] ?? {};
}

/** "bank" for a bank account, "momo" for any mobile money wallet ("mpesa", "mobile_money") */
export const payMethodOf = (accountType: unknown): PayMethod | null => {
    const t = String(accountType ?? "").trim().toLowerCase();
    if (!t) return null;
    return t === "bank" || t === "bank_transfer" ? "bank" : "momo";
};

/**
 * A network's name reduced so the names customers pick, provider codes and
 * spellings agree: "MTN Momo", "MTN" and "mtn" are one network, as are
 * "Telecel (Vodafone)" and "VOD", "AirtelTigo" and "ATM", "Mpesa" and "M-Pesa".
 */
const NETWORK_ALIASES: Record<string, string> = {
    vod: "telecel", vodafone: "telecel", telecelvodafone: "telecel", vodafonecash: "telecel", telecelcash: "telecel",
    atm: "airteltigo", at: "airteltigo", airteltigomoney: "airteltigo",
    mpesake: "mpesa", safaricom: "mpesa", safaricommpesa: "mpesa", mpsake: "mpesa",
};
export const networkKey = (name: unknown): string => {
    const raw = String(name ?? "").toLowerCase().replace(/\b(mobile|money|momo|cash)\b/g, " ").replace(/[^a-z0-9]/g, "");
    return NETWORK_ALIASES[raw] ?? raw;
};

/** Whether the admin switched this network off */
export const networkIsOff = (sw: MethodSwitch, network: unknown): boolean => {
    const key = networkKey(network);
    return !!key && (sw.networksOff ?? []).some((n) => networkKey(n) === key);
};
