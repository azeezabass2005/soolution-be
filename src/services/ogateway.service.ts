import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import config from "../config/env.config";
import logger from "../utils/logger.utils";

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
        this.client = axios.create({
            baseURL: config.OGATEWAY_BASE_URL || "https://api.ogateway.io",
            timeout: 30_000,
            headers: { "Content-Type": "application/json", accept: "application/json" },
        });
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
            logger.error("OGateway request failed", { method, path, status, message: data?.message || error?.message });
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
     * NGN per 1 unit (GHS or KES), cached 30 seconds. OGateway quotes the more
     * valuable currency per unit of the other; GHS and KES are both worth more
     * than ₦1, so the value is taken as NGN per unit whichever way it comes.
     */
    async ngnPerUnit(currency: string, direction: "send" | "receive"): Promise<number> {
        const cur = currency.toUpperCase();
        const [source, destination] = direction === "send" ? ["NGN", cur] : [cur, "NGN"];
        const key = `${source}-${destination}`;
        const cached = this.rates.get(key);
        if (cached && Date.now() - cached.at < 30_000) return cached.rate;
        const data = await this.request<{ rate?: number | string }>("get", "/rates", undefined, { source, destination, amount: 1 });
        const raw = Number(data?.rate);
        if (!(raw > 0)) throw new OGatewayError(`OGateway didn't return a usable NGN/${cur} rate`, 502, data);
        const rate = raw >= 1 ? raw : 1 / raw;
        this.rates.set(key, { rate, at: Date.now() });
        return rate;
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
            callbackURL: config.OGATEWAY_CALLBACK_URL || undefined,
        });
        return Array.isArray(data) ? data[0] ?? {} : data ?? {};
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
