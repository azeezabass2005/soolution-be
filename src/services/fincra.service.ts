import { providerPayerName } from "../utils/payer-name.utils";
import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import https from "https";
import config from "../config/env.config";
import logger from "../utils/logger.utils";
import { logProviderCalls } from "../utils/provider-http-log";

/**
 * Fincra client: the platform's NGN and GHS rail.
 *
 *   - NGN virtual accounts (one per user) take deposits into the NGN wallet
 *   - payouts: NGN to Nigerian banks (withdrawals) and NGN→GHS to Ghana
 *     mobile money or banks (sends), priced by a quote
 *   - checkout payment links take GHS from payers (receives)
 *   - quotes price NGN↔GHS for the rates users see
 *
 * Every payout carries our own reference as `customerReference`, which Fincra
 * refuses to reuse, so a retried request can't pay twice.
 *
 * Auth: `api-key: <secret key>`. Some endpoints also need `x-business-id`.
 * Docs: https://docs.fincra.com/docs/authentication
 */

export const FINCRA_CHECKOUT_CURRENCIES = ["GHS", "NGN", "KES", "UGX", "TZS", "ZMW", "XAF", "XOF", "ZAR"] as const;
export type FincraCheckoutCurrency = (typeof FINCRA_CHECKOUT_CURRENCIES)[number];
/**
 * Methods a payer can use, per currency (Fincra's checkout table). For XOF and
 * XAF the payer picks their country and operator on Fincra's page. A method
 * Fincra has turned off is dropped and the checkout retried (createCheckout).
 * https://docs.fincra.com/docs/checkout-redirect
 */
export const FINCRA_CHECKOUT_METHODS: Record<FincraCheckoutCurrency, string[]> = {
    // Fincra no longer takes bank transfers for GHS checkouts ("bank_transfer is not available for GHS")
    GHS: ["mobile_money"],
    NGN: ["bank_transfer", "card"],
    KES: ["mobile_money", "bank_transfer"],
    UGX: ["mobile_money", "bank_transfer"],
    TZS: ["mobile_money"],
    ZMW: ["mobile_money", "card"],
    XAF: ["mobile_money"],
    XOF: ["mobile_money"],
    ZAR: ["bank_transfer", "card"],
};
export const isFincraCheckoutCurrency = (currency: string): currency is FincraCheckoutCurrency =>
    (FINCRA_CHECKOUT_CURRENCIES as readonly string[]).includes(currency);
/** Statuses after which a checkout won't change */
export const FINCRA_CHECKOUT_FINAL = new Set(["success", "successful", "failed", "expired"]);

export const FINCRA_VA_CHANNELS = ["globus", "wema", "habari", "sterling", "moniepoint", "uba", "opay"] as const;

/** Ghana mobile money networks as our forms name them (OGateway-era codes) */
export const GHS_MOMO_NETWORKS = [
    { code: "MTN", name: "MTN Mobile Money" },
    { code: "VOD", name: "Telecel Cash (Vodafone)" },
    { code: "ATM", name: "AirtelTigo Money" },
] as const;

export type PayoutDestination = "bank_account" | "mobile_money_wallet";

/**
 * Where Fincra can pay each currency (its payout docs): mobile money and/or
 * bank. GHS is the original; the rest are sent when an admin routes them here.
 */
export const FINCRA_PAYOUT_WAYS: Record<string, { momo: boolean; bank: boolean }> = {
    GHS: { momo: true, bank: true },
    KES: { momo: true, bank: true },
    UGX: { momo: true, bank: true },
    TZS: { momo: true, bank: true },
    XAF: { momo: true, bank: false },
    XOF: { momo: true, bank: false },
    ZAR: { momo: false, bank: true },
    // Zambia (its mobile money example) and Rwanda (its payout list): mobile money
    ZMW: { momo: true, bank: false },
    RWF: { momo: true, bank: false },
};
export { FINCRA_EXTRA_PAYOUT_CURRENCIES } from "../common/constant";

/** A typical amount to price a currency's rate with (prices are per unit) */
const RATE_SAMPLE: Record<string, number> = { KES: 1_000, UGX: 100_000, TZS: 100_000, XAF: 50_000, XOF: 50_000, ZAR: 500, GHS: 1_000, ZMW: 1_000, RWF: 50_000 };

/** Mobile money operators: the names people pick (ours) and how Fincra names them */
const MOMO_PATTERNS: Array<[RegExp, RegExp]> = [
    [/mtn/i, /mtn/i],
    [/vod|telecel/i, /vodafone|telecel/i],
    [/^atm$|airtel ?tigo/i, /airtel|tigo/i],
    [/m-?pesa|safaricom/i, /m-?pesa|safaricom/i],
    [/airtel/i, /airtel/i],
    [/orange/i, /orange/i],
    [/moov/i, /moov/i],
    [/wave/i, /wave/i],
    [/free/i, /free/i],
    [/vodacom/i, /vodacom|m-?pesa/i],
    [/tigo|mixx/i, /tigo|mixx/i],
    [/halo/i, /halo/i],
];

export interface FincraBank {
    code: string;
    name: string;
    swiftCode?: string;
    isMobileVerified?: boolean;
}

const BASE_URLS = {
    sandbox: "https://sandboxapi.fincra.com",
    live: "https://api.fincra.com",
};

export class FincraError extends Error {
    constructor(message: string, public status: number, public fincra?: any) {
        super(message);
    }
}

/** BVNs never leave this service unmasked, and never reach the logs */
const maskBvn = (value: unknown) => (typeof value === "string" && value.length >= 4 ? `*******${value.slice(-4)}` : value);
const maskDeep = (value: any): any => {
    if (Array.isArray(value)) return value.map(maskDeep);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = /bvn/i.test(k) && typeof v === "string" ? maskBvn(v) : maskDeep(v);
    return out;
};

/** List endpoints answer in a few shapes; take the array wherever it is */
const rows = (data: any): any[] => {
    if (Array.isArray(data)) return data;
    for (const key of ["results", "docs", "data", "items"]) if (Array.isArray(data?.[key])) return data[key];
    return [];
};

const num = (value: unknown) => {
    const n = typeof value === "string" ? parseFloat(value) : typeof value === "number" ? value : NaN;
    return isFinite(n) ? n : NaN;
};

/**
 * NGN per GHS from a quote, from its two amounts where it has them (the rate
 * field's direction isn't documented). GHS is worth tens of naira or more, so
 * a figure below 1 is GHS per NGN and is inverted.
 */
export function toNgnPerGhs(quote: { rate?: unknown; sourceAmount?: unknown; destinationAmount?: unknown; sourceCurrency?: string }): number {
    const source = num(quote.sourceAmount);
    const destination = num(quote.destinationAmount);
    let value = NaN;
    if (source > 0 && destination > 0) value = quote.sourceCurrency === "GHS" ? destination / source : source / destination;
    if (!(value > 0)) value = num(quote.rate);
    if (!(value > 0)) return NaN;
    return value < 1 ? 1 / value : value;
}

class FincraService {
    private client: AxiosInstance;
    private businessId: string | null = config.FINCRA_BUSINESS_ID || null;
    /** One account request at a time per BVN, so a double click can't open two */
    private creating = new Set<string>();

    constructor() {
        this.client = logProviderCalls(axios.create({
            baseURL: BASE_URLS[config.FINCRA_ENV],
            timeout: 30000,
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            // Fincra allow-lists the server's IPv4 address; never reach it over IPv6
            httpsAgent: new https.Agent({ family: 4, keepAlive: true }),
        }), "Fincra");
    }

    get environment() {
        return config.FINCRA_ENV;
    }

    get configured() {
        return !!config.FINCRA_SECRET_KEY;
    }

    get checkoutConfigured() {
        return !!config.FINCRA_PUBLIC_KEY;
    }

    private async request<T = any>(method: "get" | "post", path: string, { body, params, withBusiness = false, withPublicKey = false }: { body?: any; params?: any; withBusiness?: boolean; withPublicKey?: boolean } = {}): Promise<T> {
        if (!config.FINCRA_SECRET_KEY) throw new FincraError("FINCRA_SECRET_KEY is not set", 503);
        // The public key can't authenticate server calls; Fincra just answers 401
        if (config.FINCRA_SECRET_KEY.startsWith("pk_")) {
            throw new FincraError("FINCRA_SECRET_KEY is the public key (pk_…). Use the secret key from the same Fincra dashboard page.", 400);
        }
        const headers: Record<string, string> = { "api-key": config.FINCRA_SECRET_KEY };
        if (withPublicKey) {
            if (!config.FINCRA_PUBLIC_KEY) throw new FincraError("FINCRA_PUBLIC_KEY is not set; payment links need it", 503);
            if (!config.FINCRA_PUBLIC_KEY.startsWith("pk_")) throw new FincraError("FINCRA_PUBLIC_KEY should be the public key (pk_…)", 400);
            headers["x-pub-key"] = config.FINCRA_PUBLIC_KEY;
        }
        if (withBusiness) headers["x-business-id"] = await this.getBusinessId();
        try {
            const response = await this.client.request({ method, url: path, data: body, params, headers });
            return response.data;
        } catch (error: any) {
            const data = error?.response?.data;
            const status = error?.response?.status || 502;
            logger.error("Fincra request failed", { method, path, status, data: maskDeep(data), reason: error?.message });
            const message = data?.message || data?.error || (error?.response ? `Fincra returned ${status}` : `Fincra unreachable: ${error?.message}`);
            throw new FincraError(Array.isArray(message) ? message.join(", ") : String(message), status, maskDeep(data));
        }
    }

    async getBusiness() {
        const res = await this.request("get", "/profile/business/me");
        const business = res?.data ?? {};
        if (business._id && !config.FINCRA_BUSINESS_ID) this.businessId = business._id;
        return business;
    }

    /**
     * The business's balance in each currency (List wallets).
     * https://docs.fincra.com/reference/list-wallets
     */
    async getBalances(): Promise<Array<{ currency: string; available: number; ledger: number }>> {
        const business = await this.getBusinessId();
        const res = await this.request("get", "/wallets", { params: { businessID: business } });
        const list: any[] = Array.isArray(res?.data) ? res.data : Array.isArray(res?.data?.results) ? res.data.results : Array.isArray(res) ? res : [];
        return list.map((w) => ({
            currency: String(w.currency || "").toUpperCase(),
            available: Number(w.availableBalance ?? w.available_balance ?? w.balance) || 0,
            ledger: Number(w.ledgerBalance ?? w.ledger_balance ?? w.availableBalance ?? w.balance) || 0,
        })).filter((w) => w.currency);
    }

    async getBusinessId(): Promise<string> {
        if (this.businessId) return this.businessId;
        const business = await this.getBusiness();
        if (!business._id) throw new FincraError("Fincra did not return a business ID", 502);
        return business._id;
    }

    /** Every NGN virtual account on the business, page by page */
    async listVirtualAccounts() {
        const perPage = 100;
        const accounts: any[] = [];
        const seen = new Set<string>();
        for (let page = 1; ; page++) {
            const res = await this.request("get", "/profile/virtual-accounts", { params: { currency: "NGN", page, perPage } });
            const batch = rows(res?.data);
            // Stop if a page repeats (an API that ignores `page`) or runs out
            const fresh = batch.filter((a) => !seen.has(a._id || a.id));
            fresh.forEach((a) => seen.add(a._id || a.id));
            accounts.push(...fresh.map(maskDeep));
            const total = Number(res?.data?.total);
            if (!fresh.length || batch.length < perPage || (isFinite(total) && accounts.length >= total)) break;
        }
        return { accounts, total: accounts.length };
    }

    async getVirtualAccount(id: string) {
        const res = await this.request("get", `/profile/virtual-accounts/${encodeURIComponent(id)}`);
        return maskDeep(res?.data);
    }

    /**
     * Permanent individual NGN account. Fincra approves it instantly; the BVN
     * must belong to the person named, in the same name order.
     * https://docs.fincra.com/docs/ngn-virtual-account
     */
    async createVirtualAccount(input: { firstName: string; lastName: string; email?: string; bvn: string; channel?: string; merchantReference?: string }) {
        if (this.creating.has(input.bvn)) throw new FincraError("An account request for this BVN is already in progress", 409);
        this.creating.add(input.bvn);
        try {
            const body: Record<string, any> = {
                currency: "NGN",
                accountType: "individual",
                KYCInformation: {
                    firstName: input.firstName,
                    lastName: input.lastName,
                    bvn: input.bvn,
                    ...(input.email ? { email: input.email } : {}),
                },
                merchantReference: input.merchantReference || `sp-lab-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
                ...(input.channel ? { channel: input.channel } : {}),
            };
            try {
                const res = await this.request("post", "/profile/virtual-accounts/requests", { body });
                return maskDeep(res?.data);
            } catch (error) {
                // Fincra support needs the reference to trace a failed request
                if (error instanceof FincraError) {
                    logger.warn("Fincra account request failed", { merchantReference: body.merchantReference, channel: input.channel || "default", status: error.status });
                    error.message = `${error.message} (reference ${body.merchantReference}${input.channel ? `, bank ${input.channel}` : ""})`;
                }
                throw error;
            }
        } finally {
            this.creating.delete(input.bvn);
        }
    }

    /**
     * Deposits into one virtual account, each with Fincra's fee and the amount
     * that settled. The docs call the filter "the virtual account number" but
     * webhooks carry the account's ID, so both are tried.
     * https://docs.fincra.com/reference/fetch-deposits-by-virtual-account-id
     */
    async listDeposits(virtualAccountId: string, accountNumber?: string) {
        const business = await this.getBusinessId();
        const id = await this.resolveAccountId(virtualAccountId, accountNumber);
        const res = await this.request("get", "/collections", { params: { business, virtualAccount: id } });
        return rows(res?.data).map(maskDeep);
    }

    /** Account number → Fincra's 24-character account id, learnt from the account list */
    private accountIds = new Map<string, string>();

    /**
     * The live API only accepts the account's 24-character id as
     * `virtualAccount` (an account number fails validation). The id given
     * may be something else, such as what a create returned, so fall back
     * to finding the account by its number.
     */
    private async resolveAccountId(id: string, accountNumber?: string): Promise<string> {
        if (/^[0-9a-f]{24}$/i.test(id)) return id;
        const key = accountNumber || id;
        const cached = this.accountIds.get(key);
        if (cached) return cached;
        const { accounts } = await this.listVirtualAccounts();
        for (const a of accounts) {
            const n = a.accountInformation?.accountNumber || a.accountNumber;
            if (n && a._id) this.accountIds.set(n, a._id);
        }
        const match = accounts.find((a: any) => a._id === id || a.id === id || (accountNumber && (a.accountInformation?.accountNumber || a.accountNumber) === accountNumber));
        if (!match?._id) throw new FincraError("This account isn't in Fincra's account list yet; deposits can be checked once it appears", 404);
        this.accountIds.set(key, match._id);
        return match._id;
    }

    /** What Fincra charges on a checkout payment of this size. Prices only; nothing is charged. */
    async checkoutFee(type: "bank_transfer" | "card" | "payattitude" | "mobile_money", amount: number, currency: FincraCheckoutCurrency = "NGN") {
        const res = await this.request("post", "/checkout/data/fees", { body: { currency, type, amount }, withBusiness: true });
        return res?.data;
    }

    /**
     * Hosted checkout payment link. Money paid through it settles into the
     * Fincra balance of the same currency. `amount` is a whole number; the
     * docs' examples (350 GHS, decimals in amountReceived) point to major
     * units, but don't say so outright.
     * https://docs.fincra.com/docs/checkout-redirect
     */
    async createCheckout(input: {
        currency: FincraCheckoutCurrency;
        amount: number;
        customer: { name: string; email: string; phoneNumber?: string };
        paymentMethods: string[];
        feeBearer: "customer" | "business";
        reference: string;
        redirectUrl?: string;
        metadata?: Record<string, string>;
    }) {
        // A payer's phone as typed on a payment link is often not in a form Fincra takes
        // (it's optional there): send it only when it looks international, and drop it if refused
        const phone = String(input.customer.phoneNumber ?? "").replace(/[\s()-]/g, "");
        let customer: { name: string; email: string; phoneNumber?: string } = {
            // A payer's one name is accepted (sent as first and last)
            name: providerPayerName(input.customer.name),
            email: input.customer.email,
            ...(/^\+?\d{10,15}$/.test(phone) ? { phoneNumber: phone } : {}),
        };
        const send = (paymentMethods: string[]) => this.request("post", "/checkout/payments", {
            withPublicKey: true,
            body: {
                currency: input.currency,
                amount: input.amount,
                customer,
                paymentMethods,
                feeBearer: input.feeBearer,
                settlementDestination: "wallet",
                reference: input.reference,
                ...(input.redirectUrl ? { redirectUrl: input.redirectUrl } : {}),
                metadata: input.metadata ?? { source: "solutionpay-lab" },
            },
        });
        let res: any;
        try {
            try {
                res = await send(input.paymentMethods);
            } catch (error: any) {
                if (!customer.phoneNumber || /is not available for/i.test(String(error?.message || ""))) throw error;
                logger.warn("Fincra checkout refused with the payer's phone; retrying without it", { currency: input.currency, providerMessage: error?.message });
                customer = { name: customer.name, email: customer.email };
                res = await send(input.paymentMethods);
            }
        } catch (error: any) {
            // Fincra turned a method off for this currency: drop it and try once more with the rest,
            // so one unavailable method doesn't stop every payment
            const unavailable = /(\w+) is not available for/i.exec(String(error?.message || ""))?.[1];
            const rest = input.paymentMethods.filter((m) => m !== unavailable);
            if (!unavailable || rest.length === input.paymentMethods.length || !rest.length) throw error;
            logger.warn("Fincra checkout: method unavailable, retrying without it", { currency: input.currency, unavailable, retryWith: rest });
            res = await send(rest);
        }
        // Checkout answers { status: true, data: { link, reference, payCode } }
        if (!res?.data?.link) throw new FincraError(res?.message || "Fincra didn't return a payment link", 502, res);
        return res.data as { link: string; reference?: string; payCode?: string };
    }

    /**
     * Charge a payer's mobile money directly: they get a prompt on their phone
     * (or an OTP to give us), with no hosted page. Needs Fincra to enable
     * Direct Charge on the account. https://docs.fincra.com/reference/initiate-a-charge
     */
    async directCharge(input: {
        currency: string;
        amount: number;
        reference: string;
        customer: { name: string; email: string; phoneNumber?: string };
        phone: string;
        operator: string;
    }) {
        const res = await this.request("post", "/checkout/charges", {
            withBusiness: true,
            body: {
                type: "mobile_money",
                currency: input.currency,
                amount: input.amount,
                reference: input.reference,
                customer: input.customer,
                phone: input.phone,
                operator: input.operator,
                settlementDestination: "wallet",
            },
        });
        const data = res?.data;
        if (!data?.id && !data?.reference) throw new FincraError(res?.message || "Fincra didn't start the charge", 502, res);
        return data as { id: number | string; status?: string; auth_model?: string | null; message?: string; reference?: string };
    }

    /** Sends the OTP a payer received, for charges whose auth_model is OTP */
    async authorizeCharge(chargeId: string | number, otp: string) {
        const res = await this.request("post", `/checkout/charges/${encodeURIComponent(String(chargeId))}/authorize`, { withBusiness: true, body: { otp } });
        return res?.data;
    }

    /** A direct charge by our reference */
    async getChargeByReference(reference: string) {
        const res = await this.request("get", `/checkout/charges/merchant-reference/${encodeURIComponent(reference)}`, { withBusiness: true });
        return res?.data;
    }

    /** Status of a checkout by our reference. 404 until Fincra has a record of it. */
    async getCheckout(reference: string) {
        const res = await this.request("get", `/checkout/payments/merchant-reference/${encodeURIComponent(reference)}`, { withBusiness: true });
        return res?.data;
    }

    /**
     * Payout quote for an NGN bank transfer. Generating a quote prices the
     * payout and expires after 30 seconds; it does not send anything.
     * https://docs.fincra.com/reference/generate-quote
     */
    async payoutQuote(amount: number) {
        const business = await this.getBusinessId();
        const res = await this.request("post", "/quotes/generate", {
            body: {
                sourceCurrency: "NGN",
                destinationCurrency: "NGN",
                amount: String(amount),
                action: "send",
                transactionType: "disbursement",
                feeBearer: "business",
                paymentDestination: "bank_account",
                beneficiaryType: "individual",
                business,
            },
        });
        return res?.data;
    }

    // ───────────────────────── Banks and accounts ─────────────────────────

    private bankCache = new Map<string, { at: number; banks: FincraBank[] }>();

    /** Banks or mobile money providers Fincra pays out to, cached for an hour */
    async listBanks(country: string, currency: string, paymentDestination: PayoutDestination): Promise<FincraBank[]> {
        const key = `${country}:${currency}:${paymentDestination}`;
        const cached = this.bankCache.get(key);
        if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.banks;
        const res = await this.request("get", "/core/banks", { params: { country, currency, paymentDestination } });
        const banks: FincraBank[] = rows(res?.data ?? res)
            .filter((b: any) => b?.code && b?.name)
            .map((b: any) => ({ code: String(b.code), name: String(b.name).trim(), swiftCode: b.swiftCode || undefined, isMobileVerified: b.isMobileVerified }))
            .sort((a, b) => a.name.localeCompare(b.name));
        if (banks.length) this.bankCache.set(key, { at: Date.now(), banks });
        return banks;
    }

    /**
     * Fincra's mobile money code for a network as people pick it ("MTN Momo",
     * "M-Pesa", "Orange Money"...), in a country. Exact code first, then by name.
     */
    async mobileMoneyCode(country: string, currency: string, network: string): Promise<string> {
        if (currency === "GHS") return this.ghsMobileMoneyCode(network);
        const providers = await this.listBanks(country, currency, "mobile_money_wallet");
        const n = String(network || "").trim();
        const exact = providers.find((p) => p.code.toUpperCase() === n.toUpperCase() || p.name.toUpperCase() === n.toUpperCase());
        if (exact) return exact.code;
        for (const [ours, theirs] of MOMO_PATTERNS) {
            if (!ours.test(n)) continue;
            const match = providers.find((p) => theirs.test(p.name) || theirs.test(p.code));
            if (match) return match.code;
        }
        // One operator only: that's the one
        if (providers.length === 1) return providers[0].code;
        throw new FincraError(`Mobile money network ${network || "(none)"} isn't available for ${currency} payouts right now`, 422);
    }

    private unitRates = new Map<string, { at: number; rate: number }>();

    /**
     * NGN per 1 unit of a currency Fincra pays out, from a quote for a typical
     * amount (cached a minute). GHS keeps its own, both ways.
     */
    async ngnPerUnit(currency: string, direction: "send" | "receive" = "send"): Promise<number> {
        const cur = currency.toUpperCase();
        if (cur === "GHS") return this.ngnPerGhs(direction);
        if (direction === "receive") return this.ngnPerUnitReceived(cur);
        const key = `unit:${cur}`;
        const cached = this.unitRates.get(key);
        if (cached && Date.now() - cached.at < 60_000) return cached.rate;
        const amount = RATE_SAMPLE[cur] ?? 1_000;
        const ways = FINCRA_PAYOUT_WAYS[cur] ?? { momo: true, bank: true };
        const quote = await this.quote({ sourceCurrency: "NGN", destinationCurrency: cur, amount, action: "receive", transactionType: "disbursement", paymentDestination: ways.momo ? "mobile_money_wallet" : "bank_account" });
        // action "receive": `amount` arrives; sourceAmount is the naira it takes (Fincra's fee is separate)
        const rate = Number(quote.sourceAmount) / amount;
        if (!(rate > 0)) throw new FincraError(`Fincra didn't return a usable NGN/${cur} rate`, 502, quote);
        this.unitRates.set(key, { at: Date.now(), rate });
        return rate;
    }

    /**
     * NGN we get for 1 unit collected (a conversion quote of a typical amount
     * into naira, cached a minute). Read from the quote's two amounts, never
     * flipped: some currencies are worth less than ₦1 (UGX, TZS).
     */
    private async ngnPerUnitReceived(cur: string): Promise<number> {
        const key = `in:${cur}`;
        const cached = this.unitRates.get(key);
        if (cached && Date.now() - cached.at < 60_000) return cached.rate;
        const amount = RATE_SAMPLE[cur] ?? 1_000;
        const quote = await this.quote({ sourceCurrency: cur, destinationCurrency: "NGN", amount, action: "send", transactionType: "conversion", paymentDestination: "fliqpay_wallet" });
        const source = Number(quote.sourceAmount) || amount;
        const naira = Number(quote.destinationAmount ?? quote.amountToReceive);
        const rate = naira > 0 && source > 0 ? naira / source : NaN;
        if (!(rate > 0)) throw new FincraError(`Fincra didn't return a usable ${cur}/NGN rate`, 502, quote);
        this.unitRates.set(key, { at: Date.now(), rate });
        return rate;
    }

    /** Fincra's mobile money code for one of our network codes (MTN / VOD / ATM) */
    async ghsMobileMoneyCode(network: string): Promise<string> {
        const providers = await this.listBanks("GH", "GHS", "mobile_money_wallet");
        const n = (network || "").toUpperCase();
        const patterns: Record<string, RegExp> = {
            MTN: /mtn/i,
            VOD: /vodafone|telecel/i,
            ATM: /airtel|tigo/i,
        };
        const pattern = patterns[n];
        const match = providers.find((p) => p.code.toUpperCase() === n) || (pattern ? providers.find((p) => pattern.test(p.name) || pattern.test(p.code)) : undefined);
        if (!match) throw new FincraError(`Mobile money network ${network} isn't available for payouts right now`, 422);
        return match.code;
    }

    /**
     * The account holder's name for an account number: NGN banks, GHS banks (by
     * SWIFT code) and mobile money (Ghana, and the other countries Fincra names
     * wallets in, such as Kenya and Cameroon).
     */
    async resolveAccount(input: { currency: string; accountNumber: string; bankCode?: string; bankSwiftCode?: string; mobileMoneyCode?: string }) {
        const body: Record<string, string> = { accountNumber: input.accountNumber, currency: input.currency };
        if (input.mobileMoneyCode) Object.assign(body, { type: "mobile_money", mobileMoneyCode: input.mobileMoneyCode });
        else if (input.currency === "NGN") Object.assign(body, { type: "nuban", bankCode: input.bankCode || "" });
        else Object.assign(body, { type: "bank_account", ...(input.bankSwiftCode ? { bankSwiftCode: input.bankSwiftCode } : {}), ...(input.bankCode ? { bankCode: input.bankCode } : {}) });
        const res = await this.request("post", "/core/accounts/resolve", { body });
        const name = res?.data?.accountName;
        if (!name) throw new FincraError("Fincra couldn't confirm this account", 404);
        return { accountName: String(name), accountNumber: String(res?.data?.accountNumber || input.accountNumber) };
    }

    // ───────────────────────── Rates ─────────────────────────

    private rateCache = new Map<string, { at: number; ngnPerGhs: number }>();
    private rateLoading = new Map<string, Promise<number>>();

    /**
     * NGN per 1 GHS as Fincra prices it, for a payout (we buy GHS: "send") or
     * for GHS taken in through payment links (we sell GHS: "receive").
     * Priced off a quote for a typical amount; cached for a minute.
     */
    async ngnPerGhs(direction: "send" | "receive"): Promise<number> {
        const cached = this.rateCache.get(direction);
        if (cached && Date.now() - cached.at < 60_000) return cached.ngnPerGhs;
        let loading = this.rateLoading.get(direction);
        if (!loading) {
            loading = this.loadNgnPerGhs(direction).finally(() => this.rateLoading.delete(direction));
            this.rateLoading.set(direction, loading);
        }
        return loading;
    }

    private async loadNgnPerGhs(direction: "send" | "receive"): Promise<number> {
        const quote = direction === "send"
            ? await this.quote({ sourceCurrency: "NGN", destinationCurrency: "GHS", amount: 1000, action: "receive", transactionType: "disbursement", paymentDestination: "mobile_money_wallet" })
            : await this.quote({ sourceCurrency: "GHS", destinationCurrency: "NGN", amount: 1000, action: "send", transactionType: "conversion", paymentDestination: "fliqpay_wallet" });
        const ngnPerGhs = toNgnPerGhs(quote);
        if (!(ngnPerGhs > 0)) throw new FincraError("Fincra didn't return a usable NGN/GHS rate", 502, quote);
        this.rateCache.set(direction, { at: Date.now(), ngnPerGhs });
        return ngnPerGhs;
    }

    /**
     * A quote. With action "receive" the amount is what arrives (destination
     * currency); with "send" it's what leaves. Expires in about 30 seconds.
     * https://docs.fincra.com/reference/generate-quote
     */
    async quote(input: {
        sourceCurrency: string;
        destinationCurrency: string;
        amount: number;
        action: "send" | "receive";
        transactionType: "disbursement" | "conversion";
        paymentDestination: PayoutDestination | "fliqpay_wallet";
    }) {
        const business = await this.getBusinessId();
        const res = await this.request("post", "/quotes/generate", {
            body: {
                sourceCurrency: input.sourceCurrency,
                destinationCurrency: input.destinationCurrency,
                amount: String(input.amount),
                action: input.action,
                transactionType: input.transactionType,
                feeBearer: "business",
                paymentDestination: input.paymentDestination,
                beneficiaryType: "individual",
                business,
            },
        });
        if (!res?.data) throw new FincraError(res?.message || "Fincra didn't return a quote", 502, res);
        return res.data as {
            reference: string;
            rate?: number | string;
            sourceAmount?: number | string;
            destinationAmount?: number | string;
            amountToCharge?: number | string;
            amountToReceive?: number | string;
            fee?: number | string;
            expireAt?: string;
        };
    }

    // ───────────────────────── Conversions ─────────────────────────

    /**
     * Convert between the business's own balances (e.g. GHS → NGN), at a
     * conversion quote taken just before (quotes last ~30 seconds).
     * `customerReference` is ours and unique: Fincra refuses a repeat.
     * https://docs.fincra.com/reference/initiate-currency-conversion
     */
    async convert(input: { sourceCurrency: string; destinationCurrency: string; amount: number; customerReference: string }) {
        const quote = await this.quote({
            sourceCurrency: input.sourceCurrency,
            destinationCurrency: input.destinationCurrency,
            amount: input.amount,
            action: "send",
            transactionType: "conversion",
            paymentDestination: "fliqpay_wallet",
        });
        const business = await this.getBusinessId();
        const res = await this.request("post", "/conversions/initiate", {
            body: { business, quoteReference: quote.reference, customerReference: input.customerReference },
        });
        const data = res?.data ?? {};
        if (!data.reference) throw new FincraError(res?.message || "Fincra didn't start the conversion", 502, res);
        return { quote, reference: String(data.reference), id: data.id };
    }

    /** A conversion by Fincra's reference: status, amountCharged, amountReceived, rates */
    async getConversion(reference: string) {
        const res = await this.request("get", `/conversions/reference/${encodeURIComponent(reference)}`);
        return (res?.data ?? null) as null | {
            status?: string;
            reference?: string;
            customerReference?: string;
            amountCharged?: number | string;
            amountReceived?: number | string;
            sourceCurrency?: string;
            destinationCurrency?: string;
            sourceExchangeRate?: number | string;
            destinationExchangeRate?: number | string;
            message?: string;
        };
    }

    // ───────────────────────── Payouts ─────────────────────────

    /**
     * Send money out. `customerReference` is ours and unique per payout; a
     * repeat is refused (DUPLICATE_CUSTOMER_REFERENCE), so retries are safe.
     * A cross-currency payout (NGN → GHS) needs `quoteReference`.
     * https://docs.fincra.com/reference/initiate-payout
     */
    async createPayout(input: {
        customerReference: string;
        sourceCurrency: string;
        destinationCurrency: string;
        amount: number;
        paymentDestination: PayoutDestination;
        description: string;
        quoteReference?: string;
        beneficiary: {
            firstName: string;
            lastName: string;
            accountHolderName: string;
            accountNumber: string;
            country: string;
            bankCode?: string;
            bankSwiftCode?: string;
            mobileMoneyCode?: string;
            email?: string;
        };
        senderName?: string;
    }) {
        const business = await this.getBusinessId();
        const res = await this.request("post", "/disbursements/payouts", {
            body: {
                business,
                sourceCurrency: input.sourceCurrency,
                destinationCurrency: input.destinationCurrency,
                amount: input.amount,
                description: input.description,
                customerReference: input.customerReference,
                paymentDestination: input.paymentDestination,
                ...(input.quoteReference ? { quoteReference: input.quoteReference } : {}),
                beneficiary: { type: "individual", ...input.beneficiary },
                ...(input.senderName ? { sender: { name: input.senderName } } : {}),
            },
        });
        return (res?.data ?? {}) as { id?: number | string; reference?: string; customerReference?: string; status?: string };
    }

    // ───────────────────────── Our account's history (admin dashboard) ─────────────────────────

    /**
     * Payouts, money in and out of the wallets (wallet logs), or conversions, newest first.
     * Fincra documents the filters of some of these as a body on a GET; they're sent both ways.
     */
    async history(kind: "payouts" | "wallet" | "conversions", input: { page?: number; perPage?: number; currency?: string; action?: "credit" | "debit" } = {}) {
        const business = await this.getBusinessId();
        const page = String(Math.max(1, input.page ?? 1));
        const perPage = String(Math.min(100, Math.max(1, input.perPage ?? 20)));
        const filters: Record<string, string> = { business, page, perPage };
        if (kind === "payouts" && input.currency) filters.sourceCurrency = input.currency;
        if (kind === "wallet") filters.action = input.action ?? "credit";
        const path = kind === "payouts" ? "/disbursements/payouts" : kind === "wallet" ? "/wallets/logs" : "/conversions";
        const res = await this.request("get", path, { params: kind === "conversions" ? { business } : filters, body: kind === "conversions" ? undefined : filters });
        const results = rows(res?.data ?? res);
        const total = Number(res?.data?.total ?? results.length) || results.length;
        return { results, total };
    }

    /** A payout by our reference; null when Fincra has no record of it */
    async getPayout(customerReference: string) {
        try {
            const res = await this.request("get", `/disbursements/payouts/customer-reference/${encodeURIComponent(customerReference)}`);
            return res?.data && Object.keys(res.data).length ? res.data : null;
        } catch (error) {
            if (error instanceof FincraError && error.status === 404) return null;
            throw error;
        }
    }

    // ───────────────────────── Webhooks ─────────────────────────

    /**
     * Fincra signs webhooks with HMAC-SHA512 (hex) of the JSON body using the
     * webhook key, in the `signature` header. Its examples sign the parsed
     * body re-serialised, so both the raw bytes and that form are accepted.
     * https://docs.fincra.com/docs/validating-webhook
     */
    verifyWebhookSignature(rawBody: string, parsedBody: unknown, signature: string | undefined): boolean {
        const secret = config.FINCRA_WEBHOOK_SECRET;
        if (!secret || !signature) return false;
        const given = Buffer.from(signature.trim().toLowerCase(), "utf8");
        const candidates = new Set([rawBody, JSON.stringify(parsedBody)]);
        for (const body of candidates) {
            const expected = Buffer.from(crypto.createHmac("sha512", secret).update(body).digest("hex"), "utf8");
            if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) return true;
        }
        return false;
    }
}

export default new FincraService();

/** Fincra's mobile money operator for a Ghana network as we store it ("MTN", "VOD", "MTN Momo", "Telecel Cash"…) */
export function ghsMomoOperator(network?: string | null): string | null {
    const n = String(network || "").toLowerCase();
    if (!n) return null;
    if (n.includes("mtn")) return "MTN";
    if (n.includes("vod") || n.includes("telecel")) return "VODAFONE";
    if (n.includes("airtel") || n.includes("tigo") || n === "atm") return "AIRTELTIGO";
    return null;
}

/** A Ghana number as +233XXXXXXXXX */
export function ghanaIntl(number?: string | null): string | null {
    let digits = String(number || "").replace(/\D/g, "");
    if (digits.startsWith("233")) digits = digits.slice(3);
    if (digits.startsWith("0")) digits = digits.slice(1);
    return /^\d{9}$/.test(digits) ? `+233${digits}` : null;
}
