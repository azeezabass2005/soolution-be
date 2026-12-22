import { FEATURE_KEYS, FEATURE_MODES, type FeatureMode } from "./features";
import { RoutesError, cleanStoredMethodSwitches, cleanStoredRoutes, mergeMethodSwitches, mergeRoutes, type MethodSwitchesConfig, type RoutesConfig } from "./provider-routes";
/**
 * Operational controls the admin sets: when manual payments run and at what
 * rate, and the switches that pause the platform. Stored on the platform
 * settings row (`operations`), read through platform-settings.service.
 */

/** The only sends that can go manually (paid out by our team at the admin's manual rate) */
export const MANUAL_SEND_CURRENCIES = ["GHS", "KES", "XAF", "RMB"] as const;
export const isManualSendCurrency = (currency?: string | null) => !!currency && (MANUAL_SEND_CURRENCIES as readonly string[]).includes(currency);

export interface ManualConfig {
    /** Naira per one unit of each currency, for manual payments (e.g. { GHS: 121 }) */
    rates: Record<string, number>;
    /** Days manual payments run, 0 = Sunday … 6 = Saturday (Lagos time) */
    days: number[];
    /** Opening and closing time, "HH:MM" in Lagos time (WAT) */
    open: string;
    close: string;
    /** Days closed despite being a working day (public holidays), "YYYY-MM-DD" */
    closedDates: string[];
}

export interface PauseConfig {
    /** No money moves: sends, receives, funding, withdrawals and payment links stop */
    payments: boolean;
    /** Nobody but admins can sign in */
    logins: boolean;
    /** Optional note shown to users while paused */
    message: string;
}

/** Currencies a super admin has turned off for everyone (sending, receiving, links and exchanges) */
export interface CurrenciesConfig {
    /** Hidden from users and refused: a currency, a country of one, or one way ("SEND:KES") */
    off: string[];
    /** Shown to users greyed out ("Unavailable right now") and refused; same keys as `off` */
    greyed?: string[];
}

/** Large payouts wait for an admin: anything above this (NGN) is held; 0 = off */
export interface ApprovalsConfig {
    thresholdNgn: number;
    /** Receives above this (NGN credited) are held until an admin allows withdrawal; 0 = off */
    receiveHoldNgn: number;
}

/** Alert the team when a provider balance (after payouts already on their way) falls below these; 0 = no alert */
export interface LiquidityConfig {
    /** YellowCard's USD balance: payouts are paid from it and collections land in it */
    yellowcardUsdMin: number;
    /** YellowCard's NGN balance (older; kept for the naira that does land there) */
    yellowcardNgnMin: number;
    /** Fincra's NGN balance */
    fincraNgnMin: number;
    /** Naira collected at YellowCard above this should move to Fincra for payouts (red dot for admins); 0 = no reminder */
    yellowcardNgnMoveAbove: number;
}

/**
 * When money moves to (and between) provider wallets: four modes, any mix.
 * Volatile market overrides the rest while it's on: when rates are moving
 * fast, money moves on its own clock rather than waiting for a batch or the
 * end of the day.
 */
export interface MoneyMovementConfig {
    /** Rates moving at least `movePercent` within `windowMinutes`: move every `everyMinutes` */
    volatile: { on: boolean; movePercent: number; windowMinutes: number; everyMinutes: number };
    /** `minCount` or more sends of up to `maxAmountNgn` each since the last move */
    batch: { on: boolean; minCount: number; maxAmountNgn: number };
    /** A single send of `minAmountNgn` or more: move that customer's money for it */
    large: { on: boolean; minAmountNgn: number };
    /** Once a day at `time` (Lagos), as the day's books close */
    daily: { on: boolean; time: string };
    /** Do OGateway's part (naira → KES / GHS in our wallets there) without waiting for a person */
    autoConvert: boolean;
}

/**
 * Money paid into a customer's own Ghana account number: the admin's naira
 * rate (set any time, not tied to manual-payment hours) and the fee taken
 * from the naira credited (any mix of %, fixed, minimum and cap, in NGN).
 */
export interface GhanaAccountConfig {
    /** Naira per cedi; 0 = not set (no new accounts until it is) */
    rate: number;
    fee: { percent: number; fixed: number; min: number; cap: number };
}

/**
 * Spotflow doesn't exchange, so what it moves is priced by hand: naira per
 * unit and the fee (in naira), for sends and receives. Keyed by currency (KES).
 */
export type ManualRatesConfig = Record<string, { send: GhanaAccountConfig; receive: GhanaAccountConfig }>;
export const MANUAL_RATE_CURRENCIES = ["KES"] as const;

/** Who gets the team's alerts by email, on top of the addresses set on the server */
export interface AlertsConfig {
    emails: string[];
}

/** Each feature's mode (missing = on) */
export type FeaturesConfig = Record<string, FeatureMode>;

export interface OperationsConfig {
    manual: ManualConfig;
    pause: PauseConfig;
    currencies: CurrenciesConfig;
    approvals: ApprovalsConfig;
    liquidity: LiquidityConfig;
    features: FeaturesConfig;
    alerts: AlertsConfig;
    /** Which provider moves each currency, each way (see provider-routes.ts) */
    routes: RoutesConfig;
    /** Bank, mobile money and single networks switched off per provider route (see provider-routes.ts) */
    methodSwitches: MethodSwitchesConfig;
    moneyMovement: MoneyMovementConfig;
    ghanaAccount: GhanaAccountConfig;
    /** Spotflow's rates and fees, set by the admin (see ManualRatesConfig) */
    spotflowRates: ManualRatesConfig;
    treasury: TreasuryConfig;
    adminDashboard: AdminDashboardConfig;
}

/** Our own wallets at providers that only show them on their portals (YellowCard's top-up addresses) */
export interface TreasuryConfig {
    topUpAddresses: Array<{ provider: "yellowcard"; coin: string; network: string; address: string }>;
    /** Our wallets YellowCard has whitelisted: the only places a YellowCard withdrawal can go */
    withdrawAddresses?: Array<{ provider: "yellowcard"; coin: string; network: string; address: string }>;
    /** Our company registration number (YellowCard's travel rule asks for it on withdrawals) */
    registrationNumber?: string;
    /** Naira always kept at Fincra: profit above it can be withdrawn to our bank */
    reserveNgn?: number;
    /** Our bank account, where profit is withdrawn from Fincra */
    payoutBank?: { bankCode: string; bankName: string; accountNumber: string; accountName: string } | null;
}

/** Which sections of the admin dashboard are hidden (keys the admin app defines) */
export interface AdminDashboardConfig {
    hidden: string[];
}

export const DEFAULT_OPERATIONS: OperationsConfig = {
    manual: { rates: {}, days: [1, 2, 3, 4, 5], open: "08:00", close: "20:00", closedDates: [] },
    pause: { payments: false, logins: false, message: "" },
    currencies: { off: [], greyed: [] },
    approvals: { thresholdNgn: 500_000, receiveHoldNgn: 200_000 },
    liquidity: { yellowcardUsdMin: 0, yellowcardNgnMin: 0, fincraNgnMin: 0, yellowcardNgnMoveAbove: 500_000 },
    features: {},
    alerts: { emails: [] },
    routes: {},
    methodSwitches: {},
    moneyMovement: {
        volatile: { on: true, movePercent: 0.3, windowMinutes: 30, everyMinutes: 60 },
        batch: { on: true, minCount: 2, maxAmountNgn: 500_000 },
        large: { on: true, minAmountNgn: 500_000 },
        daily: { on: true, time: "23:00" },
        autoConvert: false,
    },
    ghanaAccount: { rate: 0, fee: { percent: 0, fixed: 0, min: 0, cap: 0 } },
    spotflowRates: {},
    treasury: { topUpAddresses: [], withdrawAddresses: [], registrationNumber: "", reserveNgn: 0, payoutBank: null },
    adminDashboard: { hidden: [] },
};

export class OperationsError extends Error {}

/**
 * What can be switched off: a currency ("KES"), one country of a shared
 * currency ("XOF-BF"), and either of those one way only ("SEND:KES",
 * "RECEIVE:XOF-BF"). Each once, upper case; throws OperationsError.
 */
export function cleanCurrencyList(value: unknown): string[] {
    if (!Array.isArray(value)) throw new OperationsError("Currencies must be a list like [\"KES\", \"SEND:XOF-BF\"]");
    const out = new Set<string>();
    for (const code of value) {
        const c = String(code ?? "").trim().toUpperCase();
        if (!/^((SEND|RECEIVE):)?[A-Z]{3,4}(-[A-Z]{2})?$/.test(c)) throw new OperationsError(`${code} isn't a currency code`);
        if (c.replace(/^(SEND|RECEIVE):/, "").startsWith("NGN")) throw new OperationsError("Naira can't be turned off: it's every wallet's currency");
        out.add(c);
    }
    return [...out].sort();
}

/** Whether a route is switched off in a list: the currency, its country, or that one way */
export function routeIsOff(off: Iterable<string>, direction: "send" | "receive" | null, currency: string, country?: string | null): boolean {
    const set = new Set(off);
    const cur = currency.toUpperCase();
    const market = country ? `${cur}-${country.toUpperCase()}` : null;
    const keys = [cur, market];
    if (direction) keys.push(`${direction.toUpperCase()}:${cur}`, market ? `${direction.toUpperCase()}:${market}` : null);
    return keys.some((k) => !!k && set.has(k));
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The stored config with defaults filled in */
export function withOperationDefaults(stored: unknown): OperationsConfig {
    const s = (stored && typeof stored === "object" ? stored : {}) as Partial<OperationsConfig>;
    return {
        manual: { ...DEFAULT_OPERATIONS.manual, ...(s.manual ?? {}) },
        pause: { ...DEFAULT_OPERATIONS.pause, ...(s.pause ?? {}) },
        currencies: { off: Array.isArray(s.currencies?.off) ? [...s.currencies!.off] : [], greyed: Array.isArray(s.currencies?.greyed) ? [...s.currencies!.greyed] : [] },
        approvals: { ...DEFAULT_OPERATIONS.approvals, ...(s.approvals ?? {}) },
        // The old USD alert level (YellowCard used to settle in dollars) doesn't carry over to naira
        liquidity: {
            yellowcardUsdMin: Number(s.liquidity?.yellowcardUsdMin) || 0,
            yellowcardNgnMin: Number(s.liquidity?.yellowcardNgnMin) || 0,
            fincraNgnMin: Number(s.liquidity?.fincraNgnMin) || 0,
            yellowcardNgnMoveAbove: s.liquidity?.yellowcardNgnMoveAbove !== undefined ? Number(s.liquidity.yellowcardNgnMoveAbove) || 0 : DEFAULT_OPERATIONS.liquidity.yellowcardNgnMoveAbove,
        },
        features: { ...(s.features ?? {}) },
        alerts: { emails: Array.isArray(s.alerts?.emails) ? s.alerts!.emails.map(String) : [] },
        routes: cleanStoredRoutes(s.routes),
        methodSwitches: cleanStoredMethodSwitches(s.methodSwitches),
        moneyMovement: moneyMovementDefaults(s.moneyMovement),
        ghanaAccount: {
            rate: Number(s.ghanaAccount?.rate) > 0 ? Number(s.ghanaAccount?.rate) : 0,
            fee: { ...DEFAULT_OPERATIONS.ghanaAccount.fee, ...(s.ghanaAccount?.fee ?? {}) },
        },
        spotflowRates: storedManualRates(s.spotflowRates),
        treasury: {
            topUpAddresses: Array.isArray(s.treasury?.topUpAddresses) ? s.treasury!.topUpAddresses.map((a) => ({ ...a })) : [],
            withdrawAddresses: Array.isArray(s.treasury?.withdrawAddresses) ? s.treasury!.withdrawAddresses.map((a) => ({ ...a })) : [],
            registrationNumber: typeof s.treasury?.registrationNumber === "string" ? s.treasury.registrationNumber : "",
            reserveNgn: Number(s.treasury?.reserveNgn) > 0 ? Number(s.treasury!.reserveNgn) : 0,
            payoutBank: s.treasury?.payoutBank ? { ...s.treasury.payoutBank } : null,
        },
        adminDashboard: { hidden: Array.isArray(s.adminDashboard?.hidden) ? s.adminDashboard!.hidden.map(String) : [] },
    };
}

/** Checks the saved top-up addresses (throws OperationsError) */
function mergeTreasury(patch: unknown, current?: TreasuryConfig): TreasuryConfig {
    const p = (patch ?? {}) as { topUpAddresses?: unknown; withdrawAddresses?: unknown; registrationNumber?: unknown; reserveNgn?: unknown; payoutBank?: unknown };
    const registrationNumber = p.registrationNumber === undefined ? current?.registrationNumber ?? "" : String(p.registrationNumber ?? "").trim();
    if (registrationNumber && !/^[A-Za-z0-9 /-]{3,30}$/.test(registrationNumber)) throw new OperationsError("Enter the company registration number (e.g. RC1234567)");
    let reserveNgn = current?.reserveNgn ?? 0;
    if (p.reserveNgn !== undefined) {
        const n = Number(p.reserveNgn);
        if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new OperationsError("Enter the reserve in naira (0 or more)");
        reserveNgn = Math.round(n * 100) / 100;
    }
    return {
        topUpAddresses: p.topUpAddresses === undefined ? current?.topUpAddresses ?? [] : cleanAddresses(p.topUpAddresses, "top-up"),
        withdrawAddresses: p.withdrawAddresses === undefined ? current?.withdrawAddresses ?? [] : cleanAddresses(p.withdrawAddresses, "withdrawal"),
        registrationNumber,
        reserveNgn,
        payoutBank: p.payoutBank === undefined ? current?.payoutBank ?? null : cleanPayoutBank(p.payoutBank),
    };
}

function cleanPayoutBank(raw: unknown): TreasuryConfig["payoutBank"] {
    if (raw === null) return null;
    const b = (raw ?? {}) as Record<string, unknown>;
    const bankCode = String(b.bankCode ?? "").trim();
    const bankName = String(b.bankName ?? "").trim().slice(0, 80);
    const accountNumber = String(b.accountNumber ?? "").replace(/\s/g, "");
    const accountName = String(b.accountName ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
    if (!/^[0-9A-Za-z]{2,12}$/.test(bankCode) || !bankName) throw new OperationsError("Pick our bank");
    if (!/^\d{10}$/.test(accountNumber)) throw new OperationsError("Enter the 10-digit account number");
    if (accountName.length < 3) throw new OperationsError("Check the account name");
    return { bankCode, bankName, accountNumber, accountName };
}

function cleanAddresses(list: unknown, what: string): TreasuryConfig["topUpAddresses"] {
    if (!Array.isArray(list)) throw new OperationsError(`The ${what} addresses must be a list`);
    if (list.length > 20) throw new OperationsError(`Up to 20 ${what} addresses`);
    return list.map((raw: any) => {
        const coin = String(raw?.coin ?? "").trim().toUpperCase();
        const network = String(raw?.network ?? "").trim().toUpperCase();
        const address = String(raw?.address ?? "").trim();
        if (!/^[A-Z0-9]{2,10}$/.test(coin)) throw new OperationsError("Enter the coin (e.g. USDT)");
        if (!/^[A-Z0-9 ()-]{2,20}$/.test(network)) throw new OperationsError("Enter the network (e.g. TRC20)");
        if (!/^[A-Za-z0-9:_-]{20,120}$/.test(address)) throw new OperationsError(`That ${coin} address doesn't look right`);
        return { provider: "yellowcard" as const, coin, network, address };
    });
}

/** Checks the hidden admin dashboard sections (throws OperationsError) */
function mergeAdminDashboard(patch: unknown): AdminDashboardConfig {
    const hidden = (patch as { hidden?: unknown })?.hidden;
    if (!Array.isArray(hidden)) throw new OperationsError("Hidden sections must be a list");
    const keys = [...new Set(hidden.map((k) => String(k).trim()).filter((k) => /^[a-z0-9_-]{1,40}$/.test(k)))];
    if (keys.length > 50) throw new OperationsError("Too many hidden sections");
    return { hidden: keys };
}

/** Checks a change to the Ghana account rate and fee (throws OperationsError) */
const NO_FEE = { percent: 0, fixed: 0, min: 0, cap: 0 };
const storedRateFee = (v: any): GhanaAccountConfig => ({ rate: Number(v?.rate) > 0 ? Number(v.rate) : 0, fee: { ...NO_FEE, ...(v?.fee ?? {}) } });
function storedManualRates(stored: unknown): ManualRatesConfig {
    const out: ManualRatesConfig = {};
    if (!stored || typeof stored !== "object") return out;
    for (const c of MANUAL_RATE_CURRENCIES) {
        const v = (stored as any)[c];
        if (v) out[c] = { send: storedRateFee(v.send), receive: storedRateFee(v.receive) };
    }
    return out;
}

/** `{ KES: { send: { rate, fee }, receive: { rate, fee } } }`, each part optional */
function mergeManualRates(current: ManualRatesConfig, patch: unknown): ManualRatesConfig {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new OperationsError("Spotflow rates must be an object");
    const next: ManualRatesConfig = structuredClone(current);
    for (const [rawCurrency, value] of Object.entries(patch as Record<string, unknown>)) {
        const currency = rawCurrency.toUpperCase();
        if (!(MANUAL_RATE_CURRENCIES as readonly string[]).includes(currency)) throw new OperationsError(`Spotflow rates can be set for ${MANUAL_RATE_CURRENCIES.join(", ")} only`);
        if (!value || typeof value !== "object") throw new OperationsError(`Spotflow's ${currency} rates must be an object`);
        const base = next[currency] ?? { send: storedRateFee(null), receive: storedRateFee(null) };
        for (const direction of ["send", "receive"] as const) {
            const part = (value as any)[direction];
            if (part !== undefined) base[direction] = mergeGhanaAccount(base[direction], part, `Spotflow's ${currency} ${direction} rate`, currency);
        }
        next[currency] = base;
    }
    return next;
}

function mergeGhanaAccount(current: GhanaAccountConfig, patch: unknown, what = "The Ghana account", unit = "cedi"): GhanaAccountConfig {
    if (!patch || typeof patch !== "object") throw new OperationsError(`${what} settings must be an object`);
    const p = patch as { rate?: unknown; fee?: Record<string, unknown> };
    const next: GhanaAccountConfig = { rate: current.rate, fee: { ...current.fee } };
    if (p.rate !== undefined) {
        const n = p.rate === null || p.rate === "" ? 0 : Number(p.rate);
        if (!isFinite(n) || n < 0 || n > 1_000_000) throw new OperationsError(`Enter ${what === "The Ghana account" ? "the Ghana account rate" : what} in naira per ${unit}`);
        next.rate = Math.round(n * 10_000) / 10_000;
    }
    if (p.fee) {
        for (const key of ["percent", "fixed", "min", "cap"] as const) {
            if (p.fee[key] === undefined) continue;
            const n = p.fee[key] === null || p.fee[key] === "" ? 0 : Number(p.fee[key]);
            const max = key === "percent" ? 100 : 100_000_000;
            if (!isFinite(n) || n < 0 || n > max) throw new OperationsError(key === "percent" ? `${what} fee % must be 0 to 100` : `${what} fee's ${key} must be 0 or more (naira)`);
            next.fee[key] = Math.round(n * 100) / 100;
        }
        if (next.fee.cap > 0 && next.fee.min > next.fee.cap) throw new OperationsError(`${what} fee's minimum can't be above its cap`);
    }
    return next;
}

/** The stored money movement settings with defaults for anything missing */
function moneyMovementDefaults(stored: unknown): MoneyMovementConfig {
    const m = (stored && typeof stored === "object" ? stored : {}) as Partial<MoneyMovementConfig>;
    const d = DEFAULT_OPERATIONS.moneyMovement;
    return {
        volatile: { ...d.volatile, ...(m.volatile ?? {}) },
        batch: { ...d.batch, ...(m.batch ?? {}) },
        large: { ...d.large, ...(m.large ?? {}) },
        daily: { ...d.daily, ...(m.daily ?? {}) },
        autoConvert: m.autoConvert === undefined ? d.autoConvert : Boolean(m.autoConvert),
    };
}

/** Checks a change to the money movement settings (throws OperationsError) */
function mergeMoneyMovement(current: MoneyMovementConfig, patch: unknown): MoneyMovementConfig {
    if (!patch || typeof patch !== "object") throw new OperationsError("Money movement settings must be an object");
    const p = patch as Partial<Record<keyof MoneyMovementConfig, any>>;
    const next: MoneyMovementConfig = structuredClone(current);
    const num = (value: unknown, min: number, max: number, message: string) => {
        const n = Number(value);
        if (!isFinite(n) || n < min || n > max) throw new OperationsError(message);
        return n;
    };
    const on = (value: unknown) => (value === undefined ? undefined : Boolean(value));
    if (p.volatile) {
        next.volatile.on = on(p.volatile.on) ?? next.volatile.on;
        if (p.volatile.movePercent !== undefined) next.volatile.movePercent = Math.round(num(p.volatile.movePercent, 0.01, 50, "Volatile market: enter the rate move in % (0.01 to 50)") * 100) / 100;
        if (p.volatile.windowMinutes !== undefined) next.volatile.windowMinutes = Math.round(num(p.volatile.windowMinutes, 5, 24 * 60, "Volatile market: the window is 5 minutes to 24 hours"));
        if (p.volatile.everyMinutes !== undefined) next.volatile.everyMinutes = Math.round(num(p.volatile.everyMinutes, 5, 24 * 60, "Volatile market: move every 5 minutes to 24 hours"));
    }
    if (p.batch) {
        next.batch.on = on(p.batch.on) ?? next.batch.on;
        if (p.batch.minCount !== undefined) next.batch.minCount = Math.round(num(p.batch.minCount, 1, 10_000, "Batch: enter how many sends (1 or more)"));
        if (p.batch.maxAmountNgn !== undefined) next.batch.maxAmountNgn = Math.round(num(p.batch.maxAmountNgn, 1, 100_000_000_000, "Batch: enter the largest send in naira"));
    }
    if (p.large) {
        next.large.on = on(p.large.on) ?? next.large.on;
        if (p.large.minAmountNgn !== undefined) next.large.minAmountNgn = Math.round(num(p.large.minAmountNgn, 1, 100_000_000_000, "Large volume: enter the amount in naira"));
    }
    if (p.daily) {
        next.daily.on = on(p.daily.on) ?? next.daily.on;
        if (p.daily.time !== undefined) {
            if (!TIME.test(String(p.daily.time))) throw new OperationsError("Daily: the time must look like 23:00");
            next.daily.time = String(p.daily.time);
        }
    }
    if (p.autoConvert !== undefined) next.autoConvert = Boolean(p.autoConvert);
    return next;
}

/** Checks an admin's change and merges it into the current config (throws OperationsError) */
export function mergeOperations(current: OperationsConfig, patch: unknown): OperationsConfig {
    if (!patch || typeof patch !== "object") throw new OperationsError("Operations settings must be an object");
    const p = patch as { manual?: Partial<ManualConfig>; pause?: Partial<PauseConfig>; currencies?: Partial<CurrenciesConfig>; approvals?: Partial<ApprovalsConfig>; liquidity?: Partial<LiquidityConfig>; features?: Record<string, unknown>; alerts?: Partial<AlertsConfig>; routes?: unknown; methodSwitches?: unknown; moneyMovement?: unknown; ghanaAccount?: unknown; spotflowRates?: unknown; treasury?: unknown; adminDashboard?: unknown };
    const next: OperationsConfig = { manual: { ...current.manual }, pause: { ...current.pause }, currencies: { off: [...current.currencies.off], greyed: [...(current.currencies.greyed ?? [])] }, approvals: { ...current.approvals }, liquidity: { ...current.liquidity }, features: { ...current.features }, alerts: { emails: [...(current.alerts?.emails ?? [])] }, routes: { ...(current.routes ?? {}) }, methodSwitches: { ...(current.methodSwitches ?? {}) }, moneyMovement: structuredClone(current.moneyMovement ?? DEFAULT_OPERATIONS.moneyMovement), ghanaAccount: structuredClone(current.ghanaAccount ?? DEFAULT_OPERATIONS.ghanaAccount), spotflowRates: structuredClone(current.spotflowRates ?? {}), treasury: structuredClone(current.treasury ?? DEFAULT_OPERATIONS.treasury), adminDashboard: structuredClone(current.adminDashboard ?? DEFAULT_OPERATIONS.adminDashboard) };
    if (p.treasury !== undefined) next.treasury = mergeTreasury(p.treasury, next.treasury);
    if (p.adminDashboard !== undefined) next.adminDashboard = mergeAdminDashboard(p.adminDashboard);
    if (p.moneyMovement !== undefined) next.moneyMovement = mergeMoneyMovement(next.moneyMovement, p.moneyMovement);
    if (p.ghanaAccount !== undefined) next.ghanaAccount = mergeGhanaAccount(next.ghanaAccount, p.ghanaAccount);
    if (p.spotflowRates !== undefined) next.spotflowRates = mergeManualRates(next.spotflowRates, p.spotflowRates);
    if (p.methodSwitches !== undefined) {
        try {
            next.methodSwitches = mergeMethodSwitches(next.methodSwitches, p.methodSwitches);
        } catch (error) {
            if (error instanceof RoutesError) throw new OperationsError(error.message);
            throw error;
        }
    }
    if (p.routes !== undefined) {
        try {
            next.routes = mergeRoutes(next.routes, p.routes);
        } catch (error) {
            if (error instanceof RoutesError) throw new OperationsError(error.message);
            throw error;
        }
    }
    if (p.alerts?.emails !== undefined) {
        if (!Array.isArray(p.alerts.emails)) throw new OperationsError("Alert emails must be a list");
        const emails = [...new Set(p.alerts.emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
        if (emails.length > 20) throw new OperationsError("Up to 20 alert emails");
        const bad = emails.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e));
        if (bad) throw new OperationsError(`"${bad}" isn't an email address`);
        next.alerts.emails = emails;
    }

    if (p.features) {
        for (const [key, mode] of Object.entries(p.features)) {
            if (!FEATURE_KEYS.includes(key)) throw new OperationsError(`Unknown feature: ${key}`);
            if (!FEATURE_MODES.includes(mode as FeatureMode)) throw new OperationsError("A feature is on, beta or off");
            next.features[key] = mode as FeatureMode;
        }
    }

    if (p.liquidity) {
        for (const key of ["yellowcardUsdMin", "yellowcardNgnMin", "fincraNgnMin", "yellowcardNgnMoveAbove"] as const) {
            if (p.liquidity[key] === undefined) continue;
            const n = Number(p.liquidity[key]);
            if (!(n >= 0) || n > 100_000_000_000) throw new OperationsError("Enter a low-balance alert amount (0 turns it off)");
            next.liquidity[key] = Math.round(n * 100) / 100;
        }
    }

    if (p.approvals?.thresholdNgn !== undefined) {
        const n = Number(p.approvals.thresholdNgn);
        if (!(n >= 0) || n > 100_000_000_000) throw new OperationsError("Enter the approval limit in naira (0 turns approvals off)");
        next.approvals.thresholdNgn = Math.round(n * 100) / 100;
    }
    if (p.approvals?.receiveHoldNgn !== undefined) {
        const n = Number(p.approvals.receiveHoldNgn);
        if (!(n >= 0) || n > 100_000_000_000) throw new OperationsError("Enter the receive hold limit in naira (0 turns it off)");
        next.approvals.receiveHoldNgn = Math.round(n * 100) / 100;
    }

    if (p.manual) {
        const m = p.manual;
        if (m.rates !== undefined) {
            if (!m.rates || typeof m.rates !== "object") throw new OperationsError("Manual rates must be a list of currency rates");
            const rates: Record<string, number> = {};
            for (const [code, value] of Object.entries(m.rates)) {
                if (!/^[A-Z]{3,4}$/.test(code)) throw new OperationsError(`${code} isn't a currency code`);
                if (value === null || value === undefined || (value as unknown) === "") continue;
                const n = Number(value);
                if (!(n > 0) || n > 1_000_000) throw new OperationsError(`Enter a manual ${code} rate above 0`);
                rates[code] = Math.round(n * 10_000) / 10_000;
            }
            next.manual.rates = rates;
        }
        if (m.days !== undefined) {
            if (!Array.isArray(m.days) || m.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
                throw new OperationsError("Choose the days manual payments run");
            }
            next.manual.days = [...new Set(m.days)].sort();
        }
        if (m.open !== undefined) {
            if (!TIME.test(String(m.open))) throw new OperationsError("Opening time must look like 08:00");
            next.manual.open = String(m.open);
        }
        if (m.close !== undefined) {
            if (!TIME.test(String(m.close))) throw new OperationsError("Closing time must look like 20:00");
            next.manual.close = String(m.close);
        }
        if (toMinutes(next.manual.close) <= toMinutes(next.manual.open)) {
            throw new OperationsError("Closing time must be after opening time");
        }
        if (m.closedDates !== undefined) {
            if (!Array.isArray(m.closedDates) || m.closedDates.some((d) => !DATE.test(String(d)))) {
                throw new OperationsError("Closed dates must look like 2026-12-25");
            }
            next.manual.closedDates = [...new Set(m.closedDates.map(String))].sort();
        }
    }

    if (p.currencies?.off !== undefined) {
        next.currencies.off = cleanCurrencyList(p.currencies.off);
    }
    if (p.currencies?.greyed !== undefined) {
        next.currencies.greyed = cleanCurrencyList(p.currencies.greyed);
    }

    if (p.pause) {
        if (p.pause.payments !== undefined) next.pause.payments = Boolean(p.pause.payments);
        if (p.pause.logins !== undefined) next.pause.logins = Boolean(p.pause.logins);
        if (p.pause.message !== undefined) next.pause.message = String(p.pause.message ?? "").trim().slice(0, 300);
    }
    return next;
}

/** Lagos is UTC+1 all year (no daylight saving) */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/** The Lagos calendar date, weekday and minute of the day for a moment */
export function lagosClock(at: Date) {
    const local = new Date(at.getTime() + LAGOS_OFFSET_MS);
    return {
        ymd: local.toISOString().slice(0, 10),
        day: local.getUTCDay(),
        minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
    };
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "8am" / "8:30pm" */
const clockLabel = (hhmm: string) => {
    const h = Number(hhmm.slice(0, 2));
    const m = hhmm.slice(3, 5);
    const suffix = h < 12 ? "am" : "pm";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}${m === "00" ? "" : `:${m}`}${suffix}`;
};

/** "Monday to Friday", "Monday, Wednesday and Friday", "every day" */
export function daysLabel(days: number[]): string {
    const sorted = [...days].sort();
    if (sorted.length === 7) return "every day";
    if (!sorted.length) return "no days";
    const contiguous = sorted.every((d, i) => i === 0 || d === sorted[i - 1] + 1);
    if (contiguous && sorted.length > 2) return `${DAY_NAMES[sorted[0]]} to ${DAY_NAMES[sorted[sorted.length - 1]]}`;
    const names = sorted.map((d) => DAY_NAMES[d]);
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "8am–8pm WAT, Monday to Friday" */
export function hoursLabel(manual: ManualConfig): string {
    return `${clockLabel(manual.open)}–${clockLabel(manual.close)} WAT, ${daysLabel(manual.days)}`;
}

export interface ManualWindow {
    open: boolean;
    /** When it next opens (null while open, or if no opening day is set) */
    opensAt: Date | null;
    hours: string;
}

/** Whether manual payments are running at `at`, and when they next open */
export function manualWindow(manual: ManualConfig, at: Date = new Date()): ManualWindow {
    const openMin = toMinutes(manual.open);
    const closeMin = toMinutes(manual.close);
    const isWorkingDay = (ymd: string, day: number) => manual.days.includes(day) && !manual.closedDates.includes(ymd);
    const now = lagosClock(at);
    const hours = hoursLabel(manual);

    if (isWorkingDay(now.ymd, now.day) && now.minutes >= openMin && now.minutes < closeMin) {
        return { open: true, opensAt: null, hours };
    }
    // The next working day's opening: later today if it's before opening, else the following days
    for (let ahead = 0; ahead <= 60; ahead++) {
        const dayStart = new Date(Date.UTC(Number(now.ymd.slice(0, 4)), Number(now.ymd.slice(5, 7)) - 1, Number(now.ymd.slice(8, 10)) + ahead));
        const ymd = dayStart.toISOString().slice(0, 10);
        const day = dayStart.getUTCDay();
        if (!isWorkingDay(ymd, day)) continue;
        if (ahead === 0 && now.minutes >= openMin) continue;
        return { open: false, opensAt: new Date(dayStart.getTime() + openMin * 60_000 - LAGOS_OFFSET_MS), hours };
    }
    return { open: false, opensAt: null, hours };
}

/** Where users are pointed when something is paused or on hold */
/** How customers reach us: the in-app Support chat, or email (no WhatsApp) */
export const SUPPORT_CONTACT = { email: "support@solutionpay.co" };
