import { providerPayerName } from "../utils/payer-name.utils";
import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import config from "../config/env.config";
import logger from "../utils/logger.utils";
import { logProviderCalls } from "../utils/provider-http-log";

/**
 * OGateway API client: mobile money payouts and collections for GHS and KES.
 * Payouts are paid from our prefunded wallet in that currency at OGateway.
 *
 * Auth: `Authorization: <api key>` (no scheme). Webhooks: HMAC-SHA512 (hex)
 * of the raw body in `x-ogateway-signature`, keyed by the webhook secret
 * (OGateway uses the API key as the secret).
 * Docs: https://docs.ogateway.io/docs/getting-started
 */

/** Where OGateway moves each currency for us (mobile money only, both ways) */
export const OGATEWAY_WAYS: Record<string, { momo: boolean; bank: boolean }> = {
    GHS: { momo: true, bank: false },
    KES: { momo: true, bank: false },
};

/** OGateway's network codes, by the names people pick (case-sensitive codes) */
const NETWORKS: Record<string, Array<[RegExp, string]>> = {
    GHS: [[/mtn/i, "MTN"], [/vod|telecel/i, "VOD"], [/airtel|tigo|^atm$/i, "ATM"]],
    KES: [[/m-?pesa|safaricom|^mps/i, "MPS_KE"], [/airtel|^atm/i, "ATM_KE"], [/equit|^eqt/i, "EQT_KE"], [/telkom|^tks/i, "TKS_KE"]],
};

export class OGatewayError extends Error {
    constructor(message: string, readonly status?: number, readonly data?: unknown) {
        super(message);
    }
}

/** A payment as OGateway reports it (create response, GET /payments/{id} or webhook) */
export interface OGatewayPayment {
    id?: string;
    amount?: number | string;
    fee?: number | string;
    currency?: string;
    status?: string;
    reference_business?: string;
    provider_message?: string;
    message?: string;
}

class OGatewayService {
    private client: AxiosInstance;
    private rates = new Map<string, { rate: number; at: number }>();

    constructor() {
        this.client = logProviderCalls(axios.create({
            baseURL: config.OGATEWAY_BASE_URL || "https://api.ogateway.io",
            timeout: 30_000,
            headers: { "Content-Type": "application/json", accept: "application/json" },
        }), "OGateway");
    }

    private headers() {
        if (!config.OGATEWAY_API_KEY) throw new OGatewayError("OGateway's API key isn't set on the server", 500);
        return { Authorization: config.OGATEWAY_API_KEY };
    }

    private async request<T = any>(method: "get" | "post", path: string, body?: unknown, params?: Record<string, unknown>): Promise<T> {
        try {
            const res = await this.client.request({ method, url: path, data: body, params, headers: this.headers() });
            return res.data as T;
        } catch (error: any) {
            if (error instanceof OGatewayError) throw error;
            const data = error?.response?.data;
            const status = error?.response?.status;
            logger.error("OGateway request failed", { method, path, status, reason: data?.message || error?.message, data });
            // Network trouble has no status: the caller decides whether the request may have gone through
            throw new OGatewayError(data?.message || data?.error || error?.message || `OGateway ${method.toUpperCase()} ${path} failed`, status, data);
        }
    }

    /** OGateway's network code for a network as people pick it ("M-Pesa", "MTN Momo"…) */
    networkCode(currency: string, network: string): string {
        const cur = currency.toUpperCase();
        const n = String(network || "").trim();
        const list = NETWORKS[cur] ?? [];
        const exact = list.find(([, code]) => code === n.toUpperCase());
        if (exact) return exact[1];
        const match = list.find(([pattern]) => pattern.test(n));
        if (!match) throw new OGatewayError(`Choose a ${cur} mobile money network`, 422);
        return match[1];
    }

    /**
     * NGN per 1 unit (GHS or KES), cached 30 seconds. OGateway's /rates gives
     * `rate` as destination units per 1 source unit; GHS and KES are both worth
     * more than ₦1, so the value is taken as NGN per unit whichever way it comes.
     * If OGateway won't quote the pair directly (its docs don't promise NGN↔KES),
     * it's worked out through USDT, which it does quote for every currency.
     */
    async ngnPerUnit(currency: string, direction: "send" | "receive"): Promise<number> {
        const cur = currency.toUpperCase();
        const [source, destination] = direction === "send" ? ["NGN", cur] : [cur, "NGN"];
        const key = `${source}-${destination}`;
        const cached = this.rates.get(key);
        if (cached && Date.now() - cached.at < 30_000) return cached.rate;
        let rate: number;
        try {
            const raw = await this.quoteRate(source, destination);
            rate = raw >= 1 ? raw : 1 / raw;
        } catch (direct: any) {
            logger.warn("OGateway: no direct rate; working it out through USDT", { pair: key, status: direct?.status, error: direct?.message, data: direct?.data });
            try {
                // NGN per USDT, and units of the currency per USDT
                const [ngnPerUsdt, curPerUsdt] = await Promise.all([this.quoteRate("USDT", "NGN"), this.quoteRate("USDT", cur)]);
                rate = ngnPerUsdt / curPerUsdt;
            } catch (cross: any) {
                logger.error("OGateway: no rate for this pair, directly or through USDT", { pair: key, direct: direct?.message, cross: cross?.message, data: cross?.data });
                throw direct instanceof OGatewayError ? direct : new OGatewayError(`OGateway didn't return a usable NGN/${cur} rate`, 502);
            }
        }
        if (!(rate > 0) || !isFinite(rate)) throw new OGatewayError(`OGateway didn't return a usable NGN/${cur} rate`, 502);
        this.rates.set(key, { rate, at: Date.now() });
        return rate;
    }

    /** OGateway's `rate` for a pair: destination units per 1 source unit (throws when it has none) */
    private async quoteRate(source: string, destination: string): Promise<number> {
        const data = await this.request<{ rate?: number | string; convertedAmount?: number | string }>("get", "/rates", undefined, { source, destination, amount: 1 });
        const raw = Number(data?.rate);
        if (!(raw > 0) || !isFinite(raw)) throw new OGatewayError(`OGateway returned no ${source}→${destination} rate`, 502, data);
        return raw;
    }

    /** Pays a mobile money wallet from our wallet in `currency`; OGateway refuses a repeated reference */
    async payoutMobileMoney(input: { reference: string; amount: number; currency: string; network: string; accountName: string; accountNumber: string; reason?: string }): Promise<OGatewayPayment> {
        const data = await this.request<OGatewayPayment | OGatewayPayment[]>("post", "/disbursements/mobilemoney", {
            reference: input.reference,
            reason: input.reason,
            callbackURL: config.OGATEWAY_CALLBACK_URL || undefined,
            recipients: [{ amount: input.amount, currency: input.currency, network: input.network, accountName: input.accountName, accountNumber: input.accountNumber }],
        });
        return Array.isArray(data) ? data[0] ?? {} : data ?? {};
    }

    /** Asks the payer's phone to approve paying `amount` (they get a prompt) */
    async collectMobileMoney(input: { reference: string; amount: number; currency: string; network: string; accountName: string; accountNumber: string; reason: string; email?: string }): Promise<OGatewayPayment> {
        const data = await this.request<OGatewayPayment | OGatewayPayment[]>("post", "/collections/mobilemoney", {
            ...input,
            // A payer's one name is accepted (sent as first and last)
            accountName: providerPayerName(input.accountName),
            callbackURL: config.OGATEWAY_CALLBACK_URL || undefined,
        });
        return Array.isArray(data) ? data[0] ?? {} : data ?? {};
    }

    /**
     * The name on a mobile money wallet or bank account (GET /accountquery).
     * Its docs list GHS and NGN; a not-found or rate-limit answers 400.
     */
    async accountName(input: { currency: string; accountCode: string; accountNumber: string }): Promise<{ accountName?: string; accountNumber?: string; isBank?: boolean }> {
        return this.request("get", "/accountquery", undefined, { currency: input.currency, accountCode: input.accountCode, accountNumber: input.accountNumber });
    }

    /**
     * Our wallet balances at OGateway (GET /balance). Its docs show the call
     * but not the answer, so the common shapes are read: a list of
     * { currency, balance | available | amount }, the same under `data`, or a
     * { GHS: 120.5, KES: 3000 } map.
     */
    async getBalances(): Promise<Array<{ currency: string; available: number }>> {
        const data: any = await this.request("get", "/balance");
        const body = data?.data ?? data?.balances ?? data;
        const amount = (v: any) => {
            const n = Number(typeof v === "object" && v !== null ? (v.available ?? v.availableBalance ?? v.balance ?? v.amount) : v);
            return isFinite(n) ? n : NaN;
        };
        const out: Array<{ currency: string; available: number }> = [];
        if (Array.isArray(body)) {
            for (const row of body) {
                const currency = String(row?.currency ?? row?.code ?? "").toUpperCase();
                const value = amount(row);
                if (/^[A-Z]{3,4}$/.test(currency) && !isNaN(value)) out.push({ currency, available: value });
            }
        } else if (body && typeof body === "object") {
            for (const [key, v] of Object.entries(body)) {
                const value = amount(v);
                if (/^[A-Z]{3,4}$/.test(key.toUpperCase()) && !isNaN(value)) out.push({ currency: key.toUpperCase(), available: value });
            }
        }
        if (!out.length) logger.warn("OGateway: balance answer not understood", { keys: body && typeof body === "object" ? Object.keys(body).slice(0, 10) : typeof body });
        return out;
    }

    /**
     * A temporary NGN account to fund our NGN wallet at OGateway (POST
     * /virtual-accounts). It closes after one transfer or 25 minutes.
     */
    async createFundingAccount(input: { amount: number; reference: string; email: string; firstName: string; lastName: string; phone: string }) {
        return this.request<{ type?: string; bank_code?: string; bank_name?: string; account_name?: string; account_number?: string }>("post", "/virtual-accounts", {
            email: input.email,
            amount: input.amount,
            currency: "NGN",
            first_name: input.firstName,
            last_name: input.lastName,
            phone_number: input.phone,
            reference: input.reference,
        });
    }

    /** Banks (or networks) OGateway can pay in a currency (GET /payment-methods/{currency}) */
    async payoutBanks(currency: string): Promise<Array<{ code: string; name: string }>> {
        const data: any = await this.request("get", `/payment-methods/${encodeURIComponent(currency)}`, undefined, { type: "CREDIT", channel: "BANK" });
        const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
        return list.filter((b) => b?.code && b?.name).map((b) => ({ code: String(b.code), name: String(b.name).trim() })).sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Pays a bank account from our wallet in that currency (POST /disbursements/bank, one recipient) */
    async payoutBank(input: { reference: string; senderName: string; amount: number; currency: string; bank: string; accountName: string; accountNumber: string }): Promise<OGatewayPayment> {
        const data = await this.request<OGatewayPayment | OGatewayPayment[]>("post", "/disbursements/bank", {
            senderName: input.senderName,
            reference: input.reference,
            callbackURL: config.OGATEWAY_CALLBACK_URL || undefined,
            recipients: [{ amount: input.amount, bank: input.bank, accountName: input.accountName, accountNumber: input.accountNumber, currency: input.currency }],
        });
        return Array.isArray(data) ? data[0] ?? {} : data ?? {};
    }

    /** What converting `amount` would give (GET /rates): a preview, nothing moves */
    async previewConversion(source: string, destination: string, amount: number): Promise<{ rate: number; convertedAmount: number }> {
        const data = await this.request<{ rate?: number | string; convertedAmount?: number | string }>("get", "/rates", undefined, { source, destination, amount });
        const rate = Number(data?.rate);
        const convertedAmount = Number(data?.convertedAmount);
        if (!(rate > 0)) throw new OGatewayError(`OGateway has no ${source}→${destination} rate`, 502, data);
        return { rate, convertedAmount: convertedAmount > 0 ? convertedAmount : Math.round(amount * rate * 100) / 100 };
    }

    /**
     * Converts between our wallets at OGateway (POST /converter): debits
     * `amount` of `source`, credits `destination`. Real and not reversible;
     * there's no reference or status lookup for it.
     */
    async convert(input: { source: string; destination: string; amount: number }): Promise<{ rate?: number; convertedAmount?: number; source?: string; destination?: string }> {
        const stage = /^test_/i.test(String(config.OGATEWAY_API_KEY || "")) ? "test" : "live";
        return this.request("post", "/converter", { amount: input.amount, source: input.source, destination: input.destination, stage });
    }

    /** A hosted payment page for `amount` (POST /collections/checkout) */
    async createCheckout(input: { amount: number; currency: string; channels?: string[] }): Promise<{ id?: string; checkout_url?: string }> {
        return this.request("post", "/collections/checkout", {
            amount: input.amount,
            currency: input.currency,
            callbackURL: config.OGATEWAY_CALLBACK_URL || undefined,
            ...(input.channels?.length ? { channels: input.channels } : {}),
        });
    }

    /** Payments on our OGateway account, newest first (GET /payments; cursor "offset-limit") */
    async listPayments(input: { currency: string; status?: string; type?: string; from?: string; to?: string; offset?: number; limit?: number }) {
        const offset = Math.max(0, input.offset ?? 0);
        const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
        return this.request<{ data?: any[]; meta?: Record<string, unknown> }>("get", "/payments", undefined, {
            currency: input.currency,
            ...(input.status ? { status: input.status } : {}),
            ...(input.type ? { type: input.type } : {}),
            ...(input.from ? { date_from: input.from } : {}),
            ...(input.to ? { date_to: input.to } : {}),
            cursor: `${offset}-${limit}`,
        });
    }

    /** A payment by OGateway's id */
    async getPayment(id: string): Promise<OGatewayPayment> {
        return this.request<OGatewayPayment>("get", `/payments/${encodeURIComponent(id)}`);
    }

    /** OGateway signs the raw body (HMAC-SHA512, hex) with the webhook secret, falling back to the API key */
    verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
        const secret = config.OGATEWAY_WEBHOOK_SECRET || config.OGATEWAY_API_KEY;
        if (!secret || !signature) return false;
        const expected = Buffer.from(crypto.createHmac("sha512", secret).update(rawBody).digest("hex"), "utf8");
        const given = Buffer.from(signature.trim().toLowerCase(), "utf8");
        return expected.length === given.length && crypto.timingSafeEqual(expected, given);
    }
}

/** "completed" / "failed" / "processing" from OGateway's statuses */
export const ogOutcome = (status?: string | null): "completed" | "failed" | "processing" => {
    const s = String(status || "").toUpperCase();
    if (s === "COMPLETED" || s === "SUCCESSFUL" || s === "SUCCESS") return "completed";
    if (s === "FAILED" || s === "CANCELLED" || s === "CANCELED" || s === "REVERSED") return "failed";
    return "processing";
};

export default new OGatewayService();
