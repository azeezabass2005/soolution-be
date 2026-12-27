import { providerPayerName } from "../utils/payer-name.utils";
import axios, { AxiosInstance } from "axios";
import crypto from "crypto";
import config from "../config/env.config";
import logger from "../utils/logger.utils";
import { logProviderCalls } from "../utils/provider-http-log";

/**
 * Spotflow client: NGN and GHS virtual accounts and balances, KES checkouts,
 * and payouts (POST /transfers): admins withdrawing our balance, and KES
 * sends to mobile money when an admin routes KES sends here. Has no
 * deactivate call, so nothing here can close an account.
 *
 * Auth: `Authorization: Bearer <secret key>`. Test and live share one host;
 * the key prefix (sk_test_ / sk_live_) picks the mode.
 * Docs: https://docs.spotflow.one/api-reference/authentication
 */

export const SPOTFLOW_CURRENCIES = ["NGN", "GHS"] as const;
export type SpotflowCurrency = (typeof SPOTFLOW_CURRENCIES)[number];
/** Currencies paid out through POST /transfers */
export type SpotflowPayoutCurrency = SpotflowCurrency | "KES";

/** Which Kenyan operator a network name means: M-Pesa (Safaricom) or Airtel; null for others */
export const kenyaOperator = (network: unknown): "mpesa" | "airtel" | null => {
    const n = String(network ?? "").toLowerCase().replace(/[^a-z]/g, "");
    if (!n) return null;
    if (n.includes("mpesa") || n.includes("safaricom") || n.startsWith("saf")) return "mpesa";
    if (n.includes("airtel")) return "airtel";
    return null;
};

/** How a Spotflow transfer stands, from its status word */
export const spotflowTransferOutcome = (status: unknown): "completed" | "failed" | "processing" => {
    const s = String(status ?? "").toLowerCase();
    if (["successful", "success", "completed", "complete", "paid", "settled"].includes(s)) return "completed";
    if (["failed", "failure", "declined", "rejected", "reversed", "cancelled", "canceled", "abandoned", "expired"].includes(s)) return "failed";
    return "processing";
};

export class SpotflowError extends Error {
    constructor(message: string, public status: number, public spotflow?: any) {
        super(message);
    }
}

/** List endpoints may answer with a bare array or wrap it */
const rows = (body: any): any[] => {
    if (Array.isArray(body)) return body;
    for (const key of ["data", "content", "results", "items"]) {
        if (Array.isArray(body?.[key])) return body[key];
        if (Array.isArray(body?.[key]?.data)) return body[key].data;
    }
    return [];
};
const one = (body: any) => (body && typeof body === "object" && body.data && !Array.isArray(body.data) ? body.data : body);

class SpotflowService {
    private client: AxiosInstance;
    /** One create at a time per name and currency, so a double click can't open two */
    private creating = new Set<string>();

    constructor() {
        this.client = logProviderCalls(axios.create({
            baseURL: config.SPOTFLOW_BASE_URL,
            timeout: 30000,
            headers: { Accept: "application/json", "Content-Type": "application/json" },
        }), "Spotflow");
    }

    get mode(): "live" | "test" | null {
        const key = config.SPOTFLOW_SECRET_KEY;
        if (key.startsWith("sk_live_")) return "live";
        if (key.startsWith("sk_test_")) return "test";
        return null;
    }

    get configured() {
        return !!config.SPOTFLOW_SECRET_KEY;
    }

    /** Customers can be given GHS accounts: switched on, keyed, and webhooks verifiable */
    get ghsAccountsAvailable() {
        return config.SPOTFLOW_GHS_ACCOUNTS_ENABLED && this.configured && !!this.mode && !!config.SPOTFLOW_WEBHOOK_SECRET_KEY;
    }

    /** Customers can be given their own permanent account: keyed, and webhooks verifiable */
    get staticAccountsAvailable() {
        return this.configured && !!this.mode && !!config.SPOTFLOW_WEBHOOK_SECRET_KEY;
    }

    /**
     * Spotflow signs webhooks the Standard Webhooks way: HMAC-SHA256 of
     * "{webhook-id}.{webhook-timestamp}.{raw body}" keyed with the webhook
     * secret (base64, after an optional "whsec_" prefix), sent as
     * "v1,<base64>" in x-spotflow-signature (several may be space-separated).
     * Older than 5 minutes is refused, so a captured delivery can't be replayed.
     */
    verifyWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>, now = Date.now()): boolean {
        return this.webhookProblem(rawBody, headers, now) === null;
    }

    /** Why a webhook's signature doesn't check out (null when it does); says nothing secret */
    webhookProblem(rawBody: string, headers: Record<string, string | string[] | undefined>, now = Date.now()): string | null {
        const secret = String(config.SPOTFLOW_WEBHOOK_SECRET_KEY || "").trim();
        const header = (name: string) => {
            const v = headers[name];
            return (Array.isArray(v) ? v[0] : v)?.trim();
        };
        const id = header("webhook-id");
        const timestamp = header("webhook-timestamp");
        // Spotflow sends x-spotflow-signature; the Standard Webhooks name is read too
        const signatures = [header("x-spotflow-signature"), header("webhook-signature")].filter(Boolean).join(" ") || undefined;
        if (!secret) return "SPOTFLOW_WEBHOOK_SECRET_KEY isn't set";
        if (/^(sk|pk)_(test|live)_/i.test(secret)) return "SPOTFLOW_WEBHOOK_SECRET_KEY holds an API key, not the webhook secret";
        const missing = [!id && "webhook-id", !timestamp && "webhook-timestamp", !signatures && "x-spotflow-signature"].filter(Boolean);
        if (missing.length) return `missing header(s): ${missing.join(", ")}`;
        const seconds = Number(timestamp);
        if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > 5 * 60) return `timestamp out of range (${timestamp})`;
        // Standard Webhooks secrets are base64 after "whsec_", but Spotflow's look like
        // "whsec_live_<letters and digits>" (not base64), which it uses as text. Try the
        // ways the secret can be the key; each comes from the secret, so none is weaker.
        // Spotflow's docs: remove "whsec_" and base64-decode the rest. Its live secrets read
        // "whsec_live_…", whose "_" is base64url, so that decoding (Node's reads both alphabets)
        // comes first; the text forms are kept for secrets issued the older way
        const body = secret.replace(/^whsec_/, "");
        const code = body.replace(/^(live|test)_/, "");
        const keys: Buffer[] = [];
        for (const part of [body, code]) {
            const decoded = Buffer.from(part, "base64");
            if (decoded.length >= 16) keys.push(decoded);
        }
        keys.push(Buffer.from(secret, "utf8"), Buffer.from(body, "utf8"), Buffer.from(code, "utf8"));
        const signed = `${id}.${timestamp}.${rawBody}`;
        const expected = keys.map((key) => crypto.createHmac("sha256", key).update(signed).digest());
        const matches = signatures!.split(" ").some((entry) => {
            const [version, value] = entry.split(",", 2);
            if (version !== "v1" || !value) return false;
            const given = Buffer.from(value.trim(), "base64");
            return expected.some((e) => given.length === e.length && crypto.timingSafeEqual(given, e));
        });
        if (matches) return null;
        // Test and live webhook secrets differ; a mismatch is nearly always the wrong one
        return `signature doesn't match (secret ${secret.startsWith("whsec_") ? "starts with whsec_" : "has no whsec_ prefix"}, ${secret.length} characters; check it's the ${this.mode ?? "live"} webhook secret from Settings → API Keys)`;
    }

    private async request<T = any>(method: "get" | "post", path: string, { body, params }: { body?: any; params?: any } = {}): Promise<T> {
        if (!config.SPOTFLOW_SECRET_KEY) throw new SpotflowError("SPOTFLOW_SECRET_KEY is not set", 503);
        try {
            const response = await this.client.request({
                method, url: path, data: body, params,
                headers: { Authorization: `Bearer ${config.SPOTFLOW_SECRET_KEY}` },
            });
            return response.data;
        } catch (error: any) {
            const data = error?.response?.data;
            const status = error?.response?.status || 502;
            logger.error("Spotflow request failed", { method, path, status, data, reason: error?.message });
            const message = data?.errorMessage || data?.message || data?.error || data?.detail || (error?.response ? `Spotflow returned ${status}` : `Spotflow unreachable: ${error?.message}`);
            throw new SpotflowError(Array.isArray(message) ? message.join(", ") : String(message), status, data);
        }
    }

    /** Banks (or, for KES, mobile money operators) Spotflow pays out to in a currency */
    async transferBanks(currency: SpotflowPayoutCurrency) {
        return rows(await this.request("get", `/transfers/banks/${currency}`))
            .filter((b: any) => b?.bankCode && b?.bankName)
            .map((b: any) => ({ code: String(b.bankCode), name: String(b.bankName).trim() }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /** The name on a bank account (Spotflow resolves Nigerian accounts only) */
    async resolveTransferAccount(currency: SpotflowCurrency, bankCode: string, accountNumber: string) {
        const body = one(await this.request("get", "/transfers/resolve-account", { params: { accountNumber, bankCode, currency } }));
        return { accountName: String(body?.accountName ?? "").trim() || null };
    }

    /**
     * Pays out to a bank or mobile money account (POST /transfers): from our main
     * balance, or from one sub-account's own balance when `sourceAccountId` is
     * given (Spotflow's `source.accountId`, per their team; not yet in the docs).
     * `reference` makes a retry safe.
     */
    async transfer(input: { reference: string; currency: SpotflowPayoutCurrency; amount: number; bankCode: string; accountNumber: string; accountName: string; narration?: string; sourceAccountId?: string }) {
        return one(await this.request("post", "/transfers", {
            body: {
                reference: input.reference,
                amount: Math.round(input.amount),
                currency: input.currency,
                destination: { accountNumber: input.accountNumber, accountName: input.accountName, bankCode: input.bankCode },
                ...(input.narration ? { narration: input.narration } : {}),
                ...(input.sourceAccountId ? { source: { accountId: input.sourceAccountId } } : {}),
            },
        }));
    }

    /** A transfer by our reference (GET /transfers/reference/{reference}); null when Spotflow has none */
    async getTransfer(reference: string): Promise<any | null> {
        try {
            return one(await this.request("get", `/transfers/reference/${encodeURIComponent(reference)}`));
        } catch (error: any) {
            if (error instanceof SpotflowError && error.status === 404) return null;
            throw error;
        }
    }

    private kesOperators: { at: number; codes: Partial<Record<"mpesa" | "airtel", string>> } | null = null;

    /**
     * Spotflow's code for a Kenyan mobile money operator (their codes look like
     * "SPB-1234"), from its KES payout list (kept an hour). Throws for an operator
     * it doesn't pay (Telkom…), or when the list can't be read: a code is never guessed.
     */
    async kesOperatorCode(network: unknown): Promise<string> {
        const operator = kenyaOperator(network);
        if (!operator) throw new SpotflowError("This mobile money provider isn't available right now. Choose another provider.", 400);
        if (!this.kesOperators || Date.now() - this.kesOperators.at > 60 * 60 * 1000) {
            const codes: Partial<Record<"mpesa" | "airtel", string>> = {};
            try {
                for (const b of await this.transferBanks("KES")) {
                    const which = kenyaOperator(`${b.name} ${b.code}`);
                    if (which && !codes[which]) codes[which] = b.code;
                }
            } catch (error: any) {
                logger.warn("Spotflow: couldn't read KES payout operators", { error: error?.message });
            }
            // An empty or unread list isn't kept, so the next send asks again
            this.kesOperators = Object.keys(codes).length ? { at: Date.now(), codes } : null;
        }
        const code = this.kesOperators?.codes[operator];
        if (!code) throw new SpotflowError("This mobile money provider isn't available right now. Choose another provider.", 400);
        return code;
    }

    /** Payments into our account (GET /payments), newest first */
    async listPayments(page = 0, size = 20) {
        const body = await this.request("get", "/payments", { params: { page, size } });
        return { payments: rows(body), total: Number(body?.totalElements) || rows(body).length, totalPages: Number(body?.totalPages) || 1 };
    }

    /** Main account balances, one per currency */
    async mainBalances() {
        return rows(await this.request("get", "/balances", { params: { page: 0, size: 50 } }));
    }

    /** Every permanent account (optionally one currency), page by page */
    async listStaticAccounts(currency?: SpotflowCurrency) {
        const size = 100;
        const accounts: any[] = [];
        const seen = new Set<string>();
        for (let page = 0; ; page++) {
            const batch = rows(await this.request("get", "/accounts", { params: { page, size, accountTag: "sub-account", ...(currency ? { currency } : {}) } }));
            // Stop if a page repeats (an API that ignores `page`) or runs out
            const fresh = batch.filter((a) => !seen.has(a.id));
            fresh.forEach((a) => seen.add(a.id));
            accounts.push(...fresh);
            if (!fresh.length || batch.length < size) break;
        }
        return accounts;
    }

    /** The main account of a currency (where one-time accounts pay in) */
    async mainAccountId(currency: string): Promise<string | undefined> {
        return (await this.mainBalances()).find((b: any) => b.currency === currency)?.accountId;
    }

    /**
     * Credits and debits on one account (a permanent account's id, or a main
     * account's id), newest first. `GET /transactions` isn't in Spotflow's
     * docs; it's the history their dashboard shows. Records carry no fee.
     */
    async listTransactions(accountId: string, size = 50) {
        const body = await this.request("get", "/transactions", { params: { accountId, page: 0, size } });
        // Keep only this account's rows, in case the filter is ever ignored
        const transactions = rows(body).filter((t) => !t.accountId || t.accountId === accountId).map((t) => {
            const sender = t.metadata?.sender;
            return {
                id: t.id,
                reference: t.spotflowReference || t.reference,
                // The same reference the credit webhook carries (spotflow_reference); crediting is keyed on it
                spotflowReference: t.spotflowReference ?? t.spotflow_reference ?? null,
                amount: t.amount,
                currency: t.currency,
                type: t.type,
                status: t.status,
                source: t.source,
                description: typeof t.description === "string" ? t.description.trim() : t.description,
                date: t.transactionDate || t.createdAt,
                fee: t.fee ?? t.metadata?.fee,
                sender: sender ? {
                    name: typeof sender.accountName === "string" ? sender.accountName.trim() : sender.accountName,
                    // Only the last four digits of the payer's number reach the screen
                    account: sender.accountNumber ? `••••${String(sender.accountNumber).slice(-4)}` : undefined,
                    bank: sender.bankName,
                } : undefined,
            };
        });
        return { transactions, total: typeof body?.totalElements === "number" ? body.totalElements : transactions.length };
    }

    /**
     * One account's own balance. The live API wants the account's id (uuid),
     * not the account number the docs show.
     */
    async accountBalance(accountId: string) {
        return one(await this.request("get", `/balances/accounts/${encodeURIComponent(accountId)}/balance`));
    }

    /**
     * Permanent account with its own balance. Needs the feature switched on
     * by Spotflow support first. https://docs.spotflow.one/features/static-accounts
     */
    /**
     * `autoSweep`: payments into the account move to our main balance on their
     * own (Spotflow's team; not yet in its docs), so they can be withdrawn from there.
     */
    async createStaticAccount(currency: SpotflowCurrency, accountName: string, options: { autoSweep?: boolean } = {}) {
        return this.once(`static:${currency}:${accountName.toLowerCase()}`, async () =>
            one(await this.request("post", "/accounts", { body: { currency, accountName, ...(options.autoSweep ? { autoSweep: true } : {}) } })));
    }

    /** One permanent account by its id (GET /accounts/{id}) */
    async getStaticAccount(accountId: string) {
        return one(await this.request("get", `/accounts/${encodeURIComponent(accountId)}`));
    }

    /**
     * One-off account for a set amount, paid straight into the main account;
     * expires after 30 minutes by default. https://docs.spotflow.one/features/dynamic-accounts
     */
    async createDynamicAccount(currency: SpotflowCurrency, accountName: string, amount: number, expiresIn?: number) {
        return this.once(`dynamic:${currency}:${accountName.toLowerCase()}:${amount}`, async () =>
            one(await this.request("post", "/virtual-accounts/temporary", { body: { currency, accountName, amount, ...(expiresIn ? { expiresIn } : {}) } })));
    }

    /**
     * Its hosted checkout for a payment (KES: M-Pesa or Airtel on Spotflow's page).
     * Amount in major units. https://docs.spotflow.one/api-reference/payments/initialize-collection
     */
    async initializePayment(input: {
        reference: string; currency: string; amount: number;
        customer: { email: string; name?: string; phoneNumber?: string };
        callBackUrl?: string; expiresIn?: number; metadata?: Record<string, unknown>;
    }): Promise<{ reference?: string; checkoutUrl: string; paymentCode?: string; status?: string; expiryTime?: string }> {
        // A payer's one name is accepted (sent as first and last)
        const customer = input.customer.name ? { ...input.customer, name: providerPayerName(input.customer.name) } : input.customer;
        const data: any = await this.request("post", "/payments/initialize", { body: { ...input, customer } });
        const out = data?.data ?? data;
        if (!out?.checkoutUrl) throw new SpotflowError("Spotflow returned no checkout page", 502, data);
        return out;
    }

    /** A payment's status by our reference (verify before crediting) */
    async verifyPayment(reference: string): Promise<{ reference?: string; status?: string; amount?: number; currency?: string; [k: string]: any } | null> {
        try {
            const data: any = await this.request("get", "/payments/verify", { params: { reference } });
            return data?.data ?? data ?? null;
        } catch (error) {
            if (error instanceof SpotflowError && error.status === 404) return null;
            throw error;
        }
    }

    private async once<T>(key: string, fn: () => Promise<T>): Promise<T> {
        if (this.creating.has(key)) throw new SpotflowError("The same account request is already in progress", 409);
        this.creating.add(key);
        try {
            return await fn();
        } finally {
            this.creating.delete(key);
        }
    }
}

export default new SpotflowService();
