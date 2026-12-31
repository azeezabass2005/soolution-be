import { receiveReturnUrl } from "../utils/return-url.utils";
import { providerPayerName } from "../utils/payer-name.utils";
import config from "../config/env.config";
import crypto from "crypto";
import axios, { AxiosInstance } from "axios";
import logger from "../utils/logger.utils";
import { logProviderCalls } from "../utils/provider-http-log";
import errorResponseMessage, { ErrorResponseCode, ErrorSeverity } from "../common/messages/error-response-message";
import { CURRENCY_COUNTRY, MULTI_COUNTRY_CURRENCIES, YELLOWCARD_FLOW_CURRENCIES } from "../common/payment-link.constants";
import { yellowCardReasonOf } from "../common/payment-reasons";

/** The KYC person on a payment (sender) or collection (recipient) */
export type YellowCardChannelType = "bank" | "momo";

/** A currency in one country, e.g. XOF in Côte d'Ivoire */
export interface YellowCardMarket {
    currency: string;
    country: string;
    /** The ways money moves there in this direction (bank, momo) */
    channels?: YellowCardChannelType[];
}

/** Currencies we never receive through YellowCard, whatever its channels say (shown greyed out) */
export const YELLOWCARD_RECEIVE_OFF: readonly string[] = ["ZAR"];

/** Our own rules on top of what YellowCard reports */
const withHouseRules = (config: YellowCardCountryConfig): YellowCardCountryConfig =>
    YELLOWCARD_RECEIVE_OFF.includes(String(config.currency).toUpperCase())
        ? { ...config, receive: false, channels: { send: config.channels?.send ?? [], receive: [] } }
        : config;

const NETWORK_CACHE_MS = 30 * 60 * 1000;

/**
 * YellowCard's channel types, as ours. We only ever ask YellowCard for "bank"
 * or "momo". A live EFT channel (South Africa's bank transfers) counts as bank
 * being available: YellowCard finds it when asked for "bank", the way "momo"
 * also covers "p2pmomo". Others (virtualbank, highvolumeotc…) are ignored.
 */
const ourChannelType = (raw: unknown): YellowCardChannelType | null => {
    const t = String(raw || "").toLowerCase();
    if (t === "bank" || t === "eft") return "bank";
    if (t === "momo") return "momo";
    return null;
};

/** Active rows of our kinds, each tagged with our type (the raw one stays in channelType) */
const asOurRows = (rows: any[], currency: string) => rows
    .filter((c: any) => String(c?.currency).toUpperCase() === currency.toUpperCase()
        && (c?.status ?? "active") === "active" && (c?.apiStatus ?? "active") === "active"
        && ourChannelType(c?.channelType) !== null)
    .map((c: any) => ({ ...c, ycChannelType: c.channelType, channelType: ourChannelType(c.channelType) }));

/** Live channel types per direction (withdraw = send, deposit = receive) */
const directionalTypes = (rows: any[]): { send: YellowCardChannelType[]; receive: YellowCardChannelType[] } => {
    const of = (rampType: string) => [...new Set(rows.filter((c) => c.rampType === rampType).map((c) => c.channelType as YellowCardChannelType))]
        .sort((a, b) => (a === "momo" ? -1 : 1) - (b === "momo" ? -1 : 1));
    return { send: of("withdraw"), receive: of("deposit") };
};

export interface YellowCardCountryConfig {
    country: string;
    currency: string;
    send: boolean;
    receive: boolean;
    sendMin: number;
    /** 0 means no maximum */
    sendMax: number;
    receiveMin: number;
    /** 0 means no maximum */
    receiveMax: number;
    /** Every channel type on in either direction (kept for older callers; prefer `channels`) */
    channelTypes: YellowCardChannelType[];
    /**
     * Which ways money moves, per direction: e.g. South Africa receives by bank
     * but can't send at all; Benin is mobile money only. From YellowCard's live
     * channel list; the combined summary is used when the list can't be read.
     */
    channels: { send: YellowCardChannelType[]; receive: YellowCardChannelType[] };
    /**
     * When money arrives, per direction and channel type, from YellowCard's
     * channel settlement times. Missing when the channel list can't be read.
     */
    arrival?: { send: Partial<Record<YellowCardChannelType, YellowCardArrival>>; receive: Partial<Record<YellowCardChannelType, YellowCardArrival>> };
}

/** "minutes": instant settlement; "same_day": within the day; "next_day": T+1 or later */
export type YellowCardArrival = "minutes" | "same_day" | "next_day";

/**
 * How soon a channel settles. YellowCard gives a settlementType ("instant",
 * "T+1", …) and an estimatedSettlementTime in seconds; the slower reading wins.
 */
export function channelArrival(channel: { settlementType?: unknown; estimatedSettlementTime?: unknown }): YellowCardArrival {
    const type = String(channel.settlementType ?? "").toLowerCase().replace(/[\s_-]/g, "");
    const seconds = Number(channel.estimatedSettlementTime);
    let fromType: YellowCardArrival | null = null;
    if (/^t\+?[1-9]|nextday|nextbusinessday|t1/.test(type)) fromType = "next_day";
    else if (/sameday|t\+?0|t0/.test(type)) fromType = "same_day";
    else if (type.includes("instant")) fromType = "minutes";
    let fromTime: YellowCardArrival | null = null;
    if (Number.isFinite(seconds) && seconds > 0) fromTime = seconds <= 60 * 60 ? "minutes" : seconds < 12 * 60 * 60 ? "same_day" : "next_day";
    const order: YellowCardArrival[] = ["minutes", "same_day", "next_day"];
    const picks = [fromType, fromTime].filter((a): a is YellowCardArrival => !!a);
    return picks.length ? picks.reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a)) : "minutes";
}

const COUNTRY_CONFIG_TTL_MS = 5 * 60 * 1000;

export interface KycPerson {
    name: string;
    country: string;
    phone: string;
    address?: string;
    dob?: string;
    email: string;
    idNumber?: string;
    idType?: string;
    additionalIdType?: string;
    additionalIdNumber?: string;
}

/** Env values pasted into a dashboard often keep their quotes or a stray space */
const clean = (value?: string): string => (value || "").trim().replace(/^["']|["']$/g, "").trim();

/** Longest address we send to Yellow Card: it rejects longer ones and doesn't say its limit (104 has been accepted) */
export const YC_ADDRESS_MAX = 100;

/**
 * An address short enough for Yellow Card: repeated parts (the same state
 * twice), the LGA and the country code go first, then whole parts from the
 * end, never cutting a word unless the street alone is too long.
 */
export function shortAddress(address?: string | null, max = YC_ADDRESS_MAX): string {
    const clean = String(address ?? "").replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    let parts = clean.split(",").map((p) => p.trim()).filter(Boolean);
    // The same part twice (e.g. "Lagos" as city and state)
    parts = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
    const join = () => parts.join(", ");
    // Then the LGA and a bare country code
    for (const drop of [(p: string) => /\bLGA$/i.test(p), (p: string) => /^[A-Z]{2}$/.test(p)]) {
        if (join().length <= max) break;
        const at = parts.findIndex(drop);
        if (at > 0) parts.splice(at, 1);
    }
    // Then middle parts, keeping the street (first) and the state (last)
    while (join().length > max && parts.length > 2) parts.splice(parts.length - 2, 1);
    const out = join();
    return out.length <= max ? out : out.slice(0, max).replace(/[\s,]+\S*$/, "").trim() || out.slice(0, max);
}

class YellowCardService {

    private client: AxiosInstance;
    private basePath: string;

    constructor() {
        // Dashboard-pasted values often carry quotes or spaces; a value without
        // https:// makes every call fail with a bare "Invalid URL".
        const baseURL = clean(config.YELLOWCARD_BASE_URL) || "https://sandbox.api.yellowcard.io/business";
        if (!clean(config.YELLOWCARD_API_KEY) || !clean(config.YELLOWCARD_SECRET_KEY)) {
            logger.error("YELLOWCARD_API_KEY or YELLOWCARD_SECRET_KEY is not set; YellowCard will reject every call");
        }
        if (!/^https?:\/\/[^\s/]+/i.test(baseURL)) {
            logger.error("YELLOWCARD_BASE_URL is not a full URL; every YellowCard call (rates, sends, receives) will fail. Set it like https://sandbox.api.yellowcard.io/business", { value: baseURL });
        }
        this.client = logProviderCalls(axios.create({
            baseURL,
            timeout: 30000,
            headers: { "Content-Type": "application/json" },
        }), "YellowCard");
        // Extract the path portion from the base URL for HMAC signing
        // e.g. "https://sandbox.api.yellowcard.io/business" -> "/business"
        try {
            this.basePath = new URL(baseURL).pathname.replace(/\/$/, "");
        } catch {
            this.basePath = "/business";
        }
    }

    /**
     * The person block YellowCard requires on payments ("sender") and
     * collections ("recipient"): dob as mm/dd/yyyy, and an ID.
     * Callers pass identityService.yellowCardPerson(), built from the user's
     * verified record; the placeholders below only fill gaps on the sandbox.
     */
    private kycPerson(person: KycPerson) {
        let dob = person.dob;
        if (dob && /^\d{4}-\d{2}-\d{2}$/.test(dob)) {
            const [y, m, d] = dob.split('-');
            dob = `${m}/${d}/${y}`;
        }
        return {
            name: person.name,
            country: person.country,
            phone: person.phone,
            // Yellow Card refuses long addresses ("address is too long"); a short form still identifies them
            address: shortAddress(person.address) || 'N/A',
            dob,
            email: person.email,
            idNumber: person.idNumber || '0000',
            idType: person.idType || 'license',
            // Nigeria: the NIN is the ID and the BVN the additional ID
            ...(person.additionalIdType && person.additionalIdNumber
                ? { additionalIdType: person.additionalIdType, additionalIdNumber: person.additionalIdNumber }
                : {}),
        };
    }

    /**
     * Build auth headers for each request.
     * YellowCard HMAC auth:
     *   message = ISO8601_timestamp + fullPath + METHOD [+ base64(sha256(body)) for POST/PUT]
     *   fullPath includes base path, e.g. /business/channels
     *   Authorization: YcHmacV1 {apiKey}:{base64_signature}
     */
    private getAuthHeaders(path: string, method: string, body?: any): Record<string, string> {
        const timestamp = new Date().toISOString();
        // Full path = basePath + endpoint path, e.g. /business/channels
        const fullPath = `${this.basePath}${path}`;

        // Build the message to sign: timestamp + fullPath + METHOD [+ bodyHash for POST/PUT]
        let message = `${timestamp}${fullPath}${method}`;
        if ((method === "POST" || method === "PUT") && body) {
            const bodyString = typeof body === "string" ? body : JSON.stringify(body);
            const bodyHash = crypto.createHash("sha256").update(bodyString).digest("base64");
            message += bodyHash;
        }

        const signature = crypto
            .createHmac("sha256", clean(config.YELLOWCARD_SECRET_KEY))
            .update(message)
            .digest("base64");

        return {
            Authorization: `YcHmacV1 ${clean(config.YELLOWCARD_API_KEY)}:${signature}`,
            "X-YC-Timestamp": timestamp,
        };
    }

    /**
     * Make an authenticated GET request with retry for transient errors.
     * Note: Query params are NOT included in the HMAC signature path.
     */
    private async get(path: string, params?: Record<string, any>, retries = 2) {
        let lastError: any;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                // Regenerate auth headers per attempt (timestamp-based HMAC)
                const response = await this.client.get(path, {
                    headers: this.getAuthHeaders(path, "GET"),
                    params,
                });
                return response.data;
            } catch (error: any) {
                lastError = error;
                const isTransient = !error?.response && (
                    error?.message?.includes('SSL') ||
                    error?.message?.includes('ssl') ||
                    error?.message?.includes('ECONNRESET') ||
                    error?.message?.includes('ETIMEDOUT') ||
                    error?.message?.includes('socket hang up') ||
                    error?.code === 'ECONNRESET' ||
                    error?.code === 'ETIMEDOUT'
                );
                if (isTransient && attempt < retries) {
                    logger.warn(`YellowCard GET ${path} transient error (attempt ${attempt + 1}/${retries + 1}), retrying...`, {
                        errorMessage: error?.message,
                    });
                    await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
                    continue;
                }
                logger.error("YellowCard GET raw error", {
                    path,
                    responseStatus: error?.response?.status,
                    responseData: error?.response?.data,
                    errorMessage: error?.message,
                });
                if (error?.response?.data) {
                    const ycData = error.response.data;
                    const enrichedError: any = new Error(
                        ycData.message || ycData.code || `YellowCard GET ${path} failed with status ${error.response.status}`
                    );
                    enrichedError.response = error.response;
                    enrichedError.ycError = ycData;
                    enrichedError.status = error.response.status;
                    throw enrichedError;
                }
                throw error;
            }
        }
        throw lastError;
    }

    /**
     * Make an authenticated POST request with retry for transient errors.
     */
    /** `quiet`: a refusal is an expected answer (a name lookup that finds nothing), logged as info, not an error */
    private async post(path: string, body?: any, retries = 2, quiet = false) {
        let lastError: any;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                // Regenerate auth headers per attempt (timestamp-based HMAC)
                const headers = this.getAuthHeaders(path, "POST", body);
                if (attempt === 0) {
                    logger.info("YellowCard POST request", {
                        path,
                        hasBody: !!body,
                        bodyKeys: body ? Object.keys(body) : [],
                    });
                }
                const response = await this.client.post(path, body, { headers });
                return response.data;
            } catch (error: any) {
                lastError = error;
                const isTransient = !error?.response && (
                    error?.message?.includes('SSL') ||
                    error?.message?.includes('ssl') ||
                    error?.message?.includes('ECONNRESET') ||
                    error?.message?.includes('ETIMEDOUT') ||
                    error?.message?.includes('socket hang up') ||
                    error?.code === 'ECONNRESET' ||
                    error?.code === 'ETIMEDOUT'
                );
                if (isTransient && attempt < retries) {
                    logger.warn(`YellowCard POST ${path} transient error (attempt ${attempt + 1}/${retries + 1}), retrying...`, {
                        errorMessage: error?.message,
                    });
                    await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
                    continue;
                }
                const details = {
                    path,
                    isAxiosError: error?.isAxiosError,
                    responseStatus: error?.response?.status,
                    responseData: error?.response?.data,
                    errorName: error?.name,
                    errorMessage: error?.message,
                    errorCode: error?.code,
                };
                if (quiet && error?.response) logger.info("YellowCard POST raw error", details);
                else logger.error("YellowCard POST raw error", details);
                if (error?.response?.data) {
                    const ycData = error.response.data;
                    const enrichedError: any = new Error(
                        ycData.message || ycData.code || `YellowCard POST ${path} failed with status ${error.response.status}`
                    );
                    enrichedError.response = error.response;
                    enrichedError.ycError = ycData;
                    enrichedError.status = error.response.status;
                    throw enrichedError;
                }
                throw error;
            }
        }
        throw lastError;
    }

    /**
     * Make an authenticated PUT request.
     */
    private async put(path: string, body?: any) {
        try {
            const response = await this.client.put(path, body, {
                headers: this.getAuthHeaders(path, "PUT", body),
            });
            return response.data;
        } catch (error: any) {
            logger.error("YellowCard PUT raw error", {
                path,
                responseStatus: error?.response?.status,
                responseData: error?.response?.data,
                errorMessage: error?.message,
            });
            if (error?.response?.data) {
                const ycData = error.response.data;
                const enrichedError: any = new Error(
                    ycData.message || ycData.code || `YellowCard PUT ${path} failed with status ${error.response.status}`
                );
                enrichedError.response = error.response;
                enrichedError.ycError = ycData;
                enrichedError.status = error.response.status;
                throw enrichedError;
            }
            throw error;
        }
    }

    /**
     * Make an authenticated DELETE request.
     */
    private async del(path: string) {
        const response = await this.client.delete(path, {
            headers: this.getAuthHeaders(path, "DELETE"),
        });
        return response.data;
    }

    /**
     * Get supported payment channels (Bank Transfer, Mobile Money, E-Wallets).
     */
    public async getChannels(country?: string) {
        try {
            const params: any = {};
            if (country) params.country = country;
            const data = await this.get("/channels", params);
            logger.info("YellowCard: getChannels success");
            return data;
        } catch (error: any) {
            logger.error("YellowCard: getChannels failed", { error: error?.ycError || error?.response?.data || error?.message });
            throw error;
        }
    }

    /** Country configs by "country:currency", kept briefly so every form open doesn't call YellowCard */
    private countryConfigCache = new Map<string, { at: number; value: YellowCardCountryConfig }>();

    /**
     * What YellowCard supports for a country and currency: whether send and
     * receive are active, their limits (local currency; a max of 0 means none)
     * and the channel types ("bank", "momo") to offer.
     */
    public async getCountryConfig(country: string, currency: string): Promise<YellowCardCountryConfig> {
        const key = `${country}:${currency}`.toUpperCase();
        const cached = this.countryConfigCache.get(key);
        if (cached && Date.now() - cached.at < COUNTRY_CONFIG_TTL_MS) return cached.value;
        try {
            const data = await this.get("/country/config", { country, currency });
            const raw = data?.data ?? data ?? {};
            const types: YellowCardChannelType[] = [...new Set<YellowCardChannelType>((Array.isArray(raw.channelTypes) ? raw.channelTypes as unknown[] : [])
                .map(ourChannelType).filter((t): t is YellowCardChannelType => t !== null))];
            const rows = await this.activeChannels(country, currency).catch(() => null);
            const channels = this.usable(rows ? directionalTypes(rows) : { send: types, receive: types }, await this.networkTypes(country));
            const value: YellowCardCountryConfig = {
                country: String(country).toUpperCase(),
                currency: raw.currency || currency,
                // On only when YellowCard says so and at least one way to pay is live that way
                send: raw.send === "active" && channels.send.length > 0,
                receive: raw.receive === "active" && channels.receive.length > 0,
                channels,
                sendMin: Number(raw.sendMin) || 0,
                sendMax: Number(raw.sendMax) || 0,
                receiveMin: Number(raw.receiveMin) || 0,
                receiveMax: Number(raw.receiveMax) || 0,
                channelTypes: types,
            };
            value.arrival = rows ? this.arrivalFromRows(rows) : undefined;
            const ruled = withHouseRules(value);
            this.countryConfigCache.set(key, { at: Date.now(), value: ruled });
            return ruled;
        } catch (error: any) {
            logger.error("YellowCard: getCountryConfig failed, trying the channel list", { country, currency, error: error?.ycError || error?.response?.data || error?.message });
            // Some accounts can't read /country/config; the channel list says the same thing
            const found = await this.configFromChannels(country, currency).catch(() => null);
            if (!found) throw error;
            const value = withHouseRules(found);
            this.countryConfigCache.set(key, { at: Date.now(), value });
            return value;
        }
    }

    /** A country config pieced together from YellowCard's active channels (withdraw = send, deposit = receive) */
    private async configFromChannels(country: string, currency: string): Promise<YellowCardCountryConfig> {
        const data = await this.getChannels(country);
        const rows: any[] = asOurRows(Array.isArray(data?.channels) ? data.channels : Array.isArray(data) ? data : [], currency);
        const side = (rampType: string) => rows.filter((c) => c.rampType === rampType);
        const limits = (list: any[]) => ({
            min: list.length ? Math.min(...list.map((c) => Number(c.min) || 0)) : 0,
            max: list.some((c) => !Number(c.max)) ? 0 : Math.max(0, ...list.map((c) => Number(c.max) || 0)),
        });
        const send = side("withdraw");
        const receive = side("deposit");
        const channels = this.usable(directionalTypes(rows), await this.networkTypes(country));
        return {
            country, currency,
            send: channels.send.length > 0,
            receive: channels.receive.length > 0,
            sendMin: limits(send).min, sendMax: limits(send).max,
            receiveMin: limits(receive).min, receiveMax: limits(receive).max,
            channelTypes: [...new Set(rows.map((c) => c.channelType as YellowCardChannelType))],
            channels,
            arrival: this.arrivalFromRows(rows),
        };
    }

    /** Network kinds per country (banks, mobile money providers), kept for a while: they rarely change */
    private networkCache = new Map<string, { at: number; value: Set<YellowCardChannelType> }>();

    /**
     * Which kinds of network YellowCard lists as active in a country. A channel
     * can be "on" with nothing to pay into (Malawi lists no banks; Congo lists
     * nothing yet), so a way to pay counts only when both exist. Null when the
     * list can't be read, so nothing is taken away on a hiccup.
     */
    private async networkTypes(country: string): Promise<Set<YellowCardChannelType> | null> {
        const key = String(country).toUpperCase();
        const cached = this.networkCache.get(key);
        if (cached && Date.now() - cached.at < NETWORK_CACHE_MS) return cached.value;
        try {
            const data: any = await this.getNetworks(key);
            const list: any[] = Array.isArray(data?.networks) ? data.networks : Array.isArray(data) ? data : [];
            const value = new Set<YellowCardChannelType>();
            for (const n of list) {
                if (String(n?.status || "active").toLowerCase() !== "active") continue;
                const kind = String(n?.channelType || "").toLowerCase() || (String(n?.accountNumberType || "").toLowerCase() === "phone" ? "momo" : String(n?.accountNumberType || "").toLowerCase());
                if (kind === "bank" || kind === "momo") value.add(kind);
            }
            this.networkCache.set(key, { at: Date.now(), value });
            return value;
        } catch {
            return null;
        }
    }

    /** Channel types that also have an active network to pay into */
    private usable(channels: { send: YellowCardChannelType[]; receive: YellowCardChannelType[] }, networks: Set<YellowCardChannelType> | null) {
        if (!networks) return channels;
        return { send: channels.send.filter((t) => networks.has(t)), receive: channels.receive.filter((t) => networks.has(t)) };
    }

    /** Active channels for a currency, from YellowCard's channel list */
    private async activeChannels(country: string, currency: string): Promise<any[]> {
        const data = await this.getChannels(country);
        return asOurRows(Array.isArray(data?.channels) ? data.channels : Array.isArray(data) ? data : [], currency);
    }

    private async arrivalTimes(country: string, currency: string) {
        return this.arrivalFromRows(await this.activeChannels(country, currency));
    }

    /** The slowest active channel of each type sets when money arrives that way */
    private arrivalFromRows(rows: any[]): NonNullable<YellowCardCountryConfig["arrival"]> {
        const order: YellowCardArrival[] = ["minutes", "same_day", "next_day"];
        const pick = (rampType: string) => {
            const out: Partial<Record<YellowCardChannelType, YellowCardArrival>> = {};
            for (const c of rows.filter((r) => r.rampType === rampType)) {
                const type = c.channelType as YellowCardChannelType;
                const arrival = channelArrival(c);
                if (!out[type] || order.indexOf(arrival) > order.indexOf(out[type]!)) out[type] = arrival;
            }
            return out;
        };
        return { send: pick("withdraw"), receive: pick("deposit") };
    }

    /** Extra CFA markets YellowCard turned down recently, so they aren't asked about on every page load */
    private unavailableMarkets = new Map<string, number>();

    /** The config for one of the extra countries sharing a currency, or null when YellowCard doesn't have it on */
    private async extraMarketConfig(country: string, currency: string): Promise<YellowCardCountryConfig | null> {
        const key = `${country}:${currency}`;
        const at = this.unavailableMarkets.get(key);
        if (at && Date.now() - at < COUNTRY_CONFIG_TTL_MS) return null;
        const config = await this.getCountryConfig(country, currency).catch(() => null);
        if (!config || (!config.send && !config.receive)) {
            this.unavailableMarkets.set(key, Date.now());
            return null;
        }
        return config;
    }

    /**
     * Which of our YellowCard currencies can be sent to and received in right
     * now. A currency YellowCard can't be reached for is left out. `markets`
     * says which countries: one per currency, except the CFA francs, which
     * list each country sharing them that YellowCard has on.
     */
    public async flowCurrencies(): Promise<{
        send: string[];
        receive: string[];
        markets: { send: YellowCardMarket[]; receive: YellowCardMarket[] };
        unavailable: Record<string, string>;
    }> {
        const unavailable: Record<string, string> = {};
        // GHS is listed each way an admin has routed it through YellowCard (Fincra by default)
        // (if the settings can't be read, GHS stays on its default route, Fincra)
        const ghsWays = { send: false, receive: false };
        try {
            const { default: routes } = await import("./provider-routes.service");
            ghsWays.send = (await routes.providerFor("send", "GHS")) === "yellowcard";
            ghsWays.receive = (await routes.providerFor("receive", "GHS")) === "yellowcard";
        } catch (error: any) {
            logger.warn("YellowCard: couldn't read provider routes; GHS stays with its default", { error: error?.message });
        }
        const currencies: string[] = [...YELLOWCARD_FLOW_CURRENCIES, ...(ghsWays.send || ghsWays.receive ? ["GHS"] : [])];
        const configs = await Promise.all(currencies.map((currency) =>
            this.getCountryConfig(CURRENCY_COUNTRY[currency], currency).catch((error: any) => {
                const reason = error?.response?.data?.message || error?.ycError?.message || error?.message || "YellowCard could not be reached";
                unavailable[currency] = `${error?.response?.status ? `${error.response.status}: ` : ""}${reason}`;
                return null;
            })));
        const usable = configs.filter((c): c is YellowCardCountryConfig => {
            if (!c) return false;
            if (!c.send && !c.receive) unavailable[c.currency] = "no bank or mobile money channel is on either way";
            return c.send || c.receive;
        });
        if (Object.keys(unavailable).length) logger.warn("YellowCard: some currencies are not on offer", { unavailable });

        // The other countries sharing a CFA franc, each checked on its own
        const extras = (await Promise.all(Object.entries(MULTI_COUNTRY_CURRENCIES).flatMap(([currency, countries]) =>
            countries.slice(1).map((country) => this.extraMarketConfig(country, currency)))))
            .filter((c): c is YellowCardCountryConfig => !!c);
        // GHS only the way(s) routed here
        const all = [...usable, ...extras].map((c) => (c.currency === "GHS" ? { ...c, send: c.send && ghsWays.send, receive: c.receive && ghsWays.receive } : c));
        const market = (c: YellowCardCountryConfig, flow: "send" | "receive"): YellowCardMarket => ({ currency: c.currency, country: String(c.country).toUpperCase(), channels: c.channels?.[flow] ?? c.channelTypes });
        const send = all.filter((c) => c.send);
        const receive = all.filter((c) => c.receive);
        return {
            send: [...new Set(send.map((c) => c.currency))],
            receive: [...new Set(receive.map((c) => c.currency))],
            markets: { send: send.map((c) => market(c, "send")), receive: receive.map((c) => market(c, "receive")) },
            unavailable,
        };
    }

    /**
     * Get supported financial networks (Banks, Mobile Money providers).
     */
    public async getNetworks(country?: string) {
        try {
            const params: any = {};
            if (country) params.country = country;
            const data = await this.get("/networks", params);
            logger.info("YellowCard: getNetworks success");
            return data;
        } catch (error: any) {
            logger.error("YellowCard: getNetworks failed", { error: error?.ycError || error?.response?.data || error?.message });
            throw error;
        }
    }

    /**
     * Get exchange rates for supported countries.
     */
    public async getRates() {
        try {
            const data = await this.get("/rates");
            const ratesArr = data?.rates || data || [];
            const codes = Array.isArray(ratesArr) ? ratesArr.map((r: any) => r.code || r.currency || r.currencyCode).filter(Boolean) : [];
            logger.debug("YellowCard: getRates success", { count: codes.length });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: getRates failed", { status: error?.response?.status, error: error?.response?.data || error?.message || error });
            // What the provider answered stays in the log above; customers get a plain message
            throw errorResponseMessage.createError(
                ErrorResponseCode.UNABLE_TO_COMPLETE,
                "Exchange rates are unavailable right now. Please try again in a few minutes.",
                ErrorSeverity.HIGH,
                { code: "RATES_UNAVAILABLE" },
            );
        }
    }

    /**
     * Implied rate between an arbitrary pair, bridged via USD as YellowCard
     * quotes each currency per-USD. Returns the *provider* (raw) rate; apply
     * the platform markup separately through PlatformSettingsService.
     *
     *   - direction='send'    (user pays `from`, recipient gets `to`): rate = from-units-per-`to` unit
     *   - direction='receive' (user receives `to`, sender pays `from`): rate = to-units-per-`from` unit
     *
     * In both cases the *first* currency in the name is what's multiplied:
     *   send:   fromAmount   = toAmount   × rate
     *   receive: toAmount    = fromAmount × rate
     */
    public async getImpliedRate(from: string, to: string, direction: 'send' | 'receive'): Promise<number> {
        const data = await this.getRates();
        const ratesArr = data?.rates || (Array.isArray(data) ? data : []);
        const find = (cur: string) => ratesArr.find((r: any) =>
            r.code === cur || r.currency === cur || r.currencyCode === cur,
        );
        const fromRate = find(from);
        const toRate = find(to);
        if (!fromRate || !toRate) {
            throw new Error(`No rate found for ${from}→${to}`);
        }
        const buyFrom = Number(fromRate.buy);
        const sellFrom = Number(fromRate.sell);
        const buyTo = Number(toRate.buy);
        const sellTo = Number(toRate.sell);
        if (!isFinite(buyFrom) || !isFinite(sellTo) || buyFrom <= 0 || sellTo <= 0) {
            throw new Error(`Invalid rate values for ${from}→${to}`);
        }
        return direction === 'send'
            ? buyFrom / sellTo       // from-units per to-unit
            : sellTo / buyFrom;      // to-units per from-unit  (legacy: uses sellTo/buyFrom; symmetry with display memo)
    }

    /**
     * Get account info including available balance.
     */
    public async getAccount() {
        try {
            const data = await this.get("/account");
            logger.info("YellowCard: getAccount success");
            return data;
        } catch (error: any) {
            logger.error("YellowCard: getAccount failed", { error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Our payments out (sends) or collections in (receives), newest first. The
     * current docs call them /sends/ and /receives/; older accounts answer at
     * /payments and /collections, so those are tried if the first isn't there.
     */
    public async history(kind: "payments" | "collections", input: { page?: number; perPage?: number } = {}) {
        const perPage = Math.min(100, Math.max(1, input.perPage ?? 20));
        const params = { perPage, startAt: Math.max(0, ((input.page ?? 1) - 1) * perPage), sortBy: "createdAt", orderBy: "desc" };
        const [first, second] = kind === "payments" ? ["/sends/", "/payments"] : ["/receives/", "/collections"];
        let data: any;
        try {
            data = await this.get(first, params, 0);
        } catch (error: any) {
            if (![404, 405].includes(Number(error?.response?.status))) throw error;
            data = await this.get(second, params, 0);
        }
        const list = data?.[kind] ?? data?.payments ?? data?.collections ?? data?.data ?? (Array.isArray(data) ? data : []);
        return { items: Array.isArray(list) ? list : [], perPage };
    }

    /**
     * Withdraw our USD balance as USDT/USDC to a wallet YellowCard has whitelisted
     * (POST /business/send/crypto, the "external wallet" form). Travel-rule info is
     * our own company: the money goes to our own wallet.
     */
    public async sendCrypto(input: { amount: number; coin: string; network: string; address: string; sequenceId: string; companyName: string; registrationNumber: string }) {
        return this.post("/send/crypto", {
            walletAddress: input.address,
            cryptoNetwork: input.network,
            cryptoCurrency: input.coin,
            amount: input.amount,
            fiatWallet: "USD",
            sequenceId: input.sequenceId,
            travelRuleInfo: { name: input.companyName, businessRegistrationNumber: input.registrationNumber },
        });
    }

    /** How a crypto withdrawal stands (pending, processing, complete, failed…) */
    public async getCryptoSend(id: string) {
        return this.get(`/send/crypto/${encodeURIComponent(id)}`, undefined, 0);
    }

    /**
     * Resolve/validate a bank account before sending payment.
     */
    public async resolveBankAccount(accountNumber: string, networkId: string, country: string) {
        try {
            const data = await this.post("/details/bank", { accountNumber, networkId, country });
            logger.info("YellowCard: resolveBankAccount success");
            return data;
        } catch (error: any) {
            logger.error("YellowCard: resolveBankAccount failed", { error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Resolve/validate a mobile money account before sending payment.
     */
    public async resolveMobileMoneyAccount(accountNumber: string, networkId: string, country: string, options: { quiet?: boolean } = {}) {
        try {
            const data = await this.post("/details/momo", { accountNumber, networkId, country }, 2, options.quiet);
            logger.info("YellowCard: resolveMobileMoneyAccount success");
            return data;
        } catch (error: any) {
            const details = { error: error?.response?.data || error?.message || error };
            if (options.quiet) logger.info("YellowCard: resolveMobileMoneyAccount failed", details);
            else logger.error("YellowCard: resolveMobileMoneyAccount failed", details);
            throw error;
        }
    }

    /**
     * Submit a collection request (collect money FROM a customer in local currency).
     * This is step 1 of the automatic payment flow.
     */
    public async submitCollectionRequest(params: {
        /** YellowCard picks the best active channel of this type for the country and currency */
        channelType: YellowCardChannelType;
        country: string;
        currency: string;
        sequenceId: string;
        amount?: number;
        localAmount?: number;
        sender: KycPerson;
        destination?: {
            accountName?: string;
            accountNumber?: string;
            accountType?: string;
            networkId?: string;
        };
        forceAccept?: boolean;
        /** Where YellowCard sends the payer back to on our platform; always sent (collections fail without it) */
        redirectUrl?: string;
    }) {
        try {
            // YellowCard collections API uses "recipient" (who receives funds) and "source" (where funds come from)
            // This differs from payments API which uses "sender" and "destination"

            const recipient = this.kycPerson(params.sender);

            const body: any = {
                channelType: params.channelType,
                country: params.country,
                currency: params.currency,
                sequenceId: params.sequenceId,
                customerType: "retail",
                customerUID: params.sender.email,
                recipient,
                forceAccept: params.forceAccept ?? true,
                redirectUrl: receiveReturnUrl({ redirectUrl: params.redirectUrl }),
            };
            if (params.amount != null) body.amount = params.amount;
            if (params.localAmount != null) body.localAmount = params.localAmount;
            if (params.destination) {
                // A payer's one name is accepted (sent as first and last)
                body.source = params.destination.accountName
                    ? { ...params.destination, accountName: providerPayerName(params.destination.accountName) }
                    : params.destination;
            }

            const data = await this.post("/collections", body);
            logger.info("YellowCard: submitCollectionRequest success", { sequenceId: params.sequenceId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: submitCollectionRequest failed", {
                sequenceId: params.sequenceId,
                error: error?.response?.data || error?.message || error,
            });
            throw error;
        }
    }

    /**
     * Accept a collection request for execution.
     */
    public async acceptCollectionRequest(collectionId: string) {
        try {
            const data = await this.post(`/collections/${collectionId}/accept`);
            logger.info("YellowCard: acceptCollectionRequest success", { collectionId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: acceptCollectionRequest failed", { collectionId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Look up a collection by its ID.
     */
    public async lookupCollection(collectionId: string) {
        try {
            const data = await this.get(`/collections/${collectionId}`);
            logger.info("YellowCard: lookupCollection success", { collectionId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: lookupCollection failed", { collectionId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Look up a collection by its sequenceId (your transaction reference).
     */
    public async lookupCollectionBySequenceId(sequenceId: string) {
        try {
            const data = await this.get(`/collections/sequence-id/${sequenceId}`);
            logger.info("YellowCard: lookupCollectionBySequenceId success", { sequenceId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: lookupCollectionBySequenceId failed", { sequenceId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Submit a payment/disbursement request (send money TO a recipient).
     * This is step 2 of the automatic payment flow.
     */
    public async submitPaymentRequest(params: {
        /** YellowCard picks the best active channel of this type for the country and currency */
        channelType: YellowCardChannelType;
        country: string;
        currency: string;
        sequenceId: string;
        amount?: number;
        localAmount?: number;
        sender: KycPerson;
        destination: {
            accountName: string;
            accountNumber: string;
            accountType: string;
            networkId: string;
            country: string;
        };
        reason?: string;
        forceAccept?: boolean;
    }) {
        try {
            const body: any = {
                channelType: params.channelType,
                country: params.country,
                currency: params.currency,
                sequenceId: params.sequenceId,
                sender: this.kycPerson(params.sender),
                destination: params.destination,
                reason: yellowCardReasonOf(params.reason),
                forceAccept: params.forceAccept ?? true,
            };
            if (params.amount != null) body.amount = params.amount;
            if (params.localAmount != null) body.localAmount = params.localAmount;

            const data = await this.post("/payments", body);
            logger.info("YellowCard: submitPaymentRequest success", { sequenceId: params.sequenceId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: submitPaymentRequest failed", {
                sequenceId: params.sequenceId,
                status: error?.status || error?.response?.status,
                ycError: error?.ycError,
                error: error?.ycError || error?.response?.data || error?.message || error,
            });
            throw error;
        }
    }

    /**
     * Accept a payment request for execution.
     */
    public async acceptPaymentRequest(paymentId: string) {
        try {
            const data = await this.post(`/payments/${paymentId}/accept`);
            logger.info("YellowCard: acceptPaymentRequest success", { paymentId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: acceptPaymentRequest failed", { paymentId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Deny a payment request.
     */
    public async denyPaymentRequest(paymentId: string) {
        try {
            const data = await this.post(`/payments/${paymentId}/deny`);
            logger.info("YellowCard: denyPaymentRequest success", { paymentId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: denyPaymentRequest failed", { paymentId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Look up a payment by its ID.
     */
    public async lookupPayment(paymentId: string) {
        try {
            const data = await this.get(`/payments/${paymentId}`);
            logger.info("YellowCard: lookupPayment success", { paymentId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: lookupPayment failed", { paymentId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Look up a payment by its sequenceId.
     */
    public async lookupPaymentBySequenceId(sequenceId: string) {
        try {
            const data = await this.get(`/payments/sequence-id/${sequenceId}`);
            logger.info("YellowCard: lookupPaymentBySequenceId success", { sequenceId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: lookupPaymentBySequenceId failed", { sequenceId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    /**
     * Cancel a collection request that is pending or processing.
     */
    public async cancelCollection(collectionId: string) {
        try {
            const data = await this.post(`/collections/${collectionId}/cancel`);
            logger.info("YellowCard: cancelCollection success", { collectionId });
            return data;
        } catch (error: any) {
            logger.error("YellowCard: cancelCollection failed", { collectionId, error: error?.response?.data || error?.message || error });
            throw error;
        }
    }

    // ============= WEBHOOK MANAGEMENT =============

    /**
     * Register a webhook URL with YellowCard.
     * Omit `state` to subscribe to all events, or pass e.g. "PAYMENT.COMPLETE".
     */
    public async registerWebhook(url: string, state?: string) {
        const body: any = { url, active: true };
        if (state) body.state = state;
        const data = await this.post("/webhooks", body);
        logger.info("YellowCard: webhook registered", { url, state: state || "ALL" });
        return data;
    }

    /**
     * List all registered webhooks.
     */
    public async listWebhooks() {
        const data = await this.get("/webhooks");
        return data;
    }

    /**
     * Delete/deactivate a webhook.
     */
    public async deleteWebhook(webhookId: string) {
        // YellowCard uses PUT to deactivate, or DELETE to remove
        const headers = this.getAuthHeaders(`/webhooks/${webhookId}`, "DELETE");
        const response = await this.client.delete(`/webhooks/${webhookId}`, { headers });
        logger.info("YellowCard: webhook deleted", { webhookId });
        return response.data;
    }

    /**
     * Verify a YellowCard webhook signature.
     * YellowCard signs webhook payloads with HMAC-SHA256.
     * Uses YELLOWCARD_WEBHOOK_SECRET if set, otherwise falls back to the API secret key.
     */
    public verifyWebhookSignature(payload: string, signature: string): boolean {
        const secret = config.YELLOWCARD_WEBHOOK_SECRET || config.YELLOWCARD_SECRET_KEY;
        if (!secret) {
            logger.warn("YellowCard: No webhook secret or API secret configured, rejecting webhook");
            return false;
        }

        // Try hex digest first, then base64 (YellowCard docs say base64-encoded SHA-256 HMAC)
        const hmac = crypto.createHmac("sha256", secret).update(payload);
        const hexSignature = hmac.digest("hex");
        const base64Signature = crypto.createHmac("sha256", secret).update(payload).digest("base64");

        // Compare against both formats
        try {
            const sigBuf = Buffer.from(signature);
            const hexBuf = Buffer.from(hexSignature);
            const b64Buf = Buffer.from(base64Signature);

            if (sigBuf.byteLength === hexBuf.byteLength && crypto.timingSafeEqual(sigBuf, hexBuf)) {
                return true;
            }
            if (sigBuf.byteLength === b64Buf.byteLength && crypto.timingSafeEqual(sigBuf, b64Buf)) {
                return true;
            }
        } catch {
            // Buffer length mismatch throws in timingSafeEqual — that's fine, just means no match
        }

        logger.warn("YellowCard: webhook signature mismatch", {
            receivedLength: signature.length,
            expectedHexLength: hexSignature.length,
            expectedB64Length: base64Signature.length,
        });
        return false;
    }
}

export default new YellowCardService();
