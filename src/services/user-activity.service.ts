import { and, desc, eq, lt } from "drizzle-orm";
import { refreshTokens, transactions, userActivity, users, walletTransactions } from "../db/schema";
import { exec, isUuid, toNumber } from "../repositories/utils";
import logger from "../utils/logger.utils";

/**
 * What customers do and try in the app, so the team can see why someone
 * deposited and withdrew without sending: the send that was refused, the
 * account check that failed, the quote they looked at.
 */

/** What a customer route does, in words (most specific first). Routes not listed aren't recorded. */
const ACTIONS: Array<[string, RegExp, string]> = [
    // Sending
    ["POST", /^\/yellowcard\/?$/, "Tried to send"],
    ["POST", /^\/fincra\/?$/, "Tried to send"],
    ["POST", /^\/ogw\/?$/, "Tried to send"],
    ["POST", /^\/ogateway\/?$/, "Tried to send"],
    ["POST", /^\/(ogateway|ghs)\/manual$/, "Tried to send (manual)"],
    ["POST", /^\/transactions\/alipay$/, "Tried to send to Alipay"],
    ["POST", /^\/transactions\/bank-transfer$/, "Tried a bank transfer"],
    // Receiving
    ["POST", /^\/(yellowcard|fincra|ogw|ogateway|ghs)\/collect$/, "Tried to receive"],
    ["POST", /^\/(ogateway|ghs)\/top-up$/, "Tried to top up"],
    ["POST", /^\/(ogateway|ghs)\/account$/, "Asked for an account number"],
    ["POST", /^\/ghana-account\/?$/, "Asked for a Ghana account"],
    ["POST", /^\/ghana-account\/(access|name)-requests$/, "Asked about their Ghana account"],
    // Wallet
    ["POST", /^\/wallet\/withdraw$/, "Tried to withdraw"],
    ["POST", /^\/wallet\/exchange$/, "Tried to exchange"],
    ["POST", /^\/wallet\/exchange\/quote$/, "Checked an exchange quote"],
    ["POST", /^\/wallet\/create$/, "Opened a wallet"],
    ["POST", /^\/wallet\/provision-dva$/, "Asked for a naira account number"],
    // Checks before paying
    ["GET", /^\/(yellowcard|fincra|ogw)\/quote$/, "Checked a quote"],
    ["GET", /^\/ogateway\/price$/, "Checked a quote"],
    ["POST", /^\/yellowcard\/resolve-(bank|momo)$/, "Checked a recipient's account"],
    ["POST", /^\/banks\/resolve$/, "Checked a bank account"],
    ["GET", /^\/wallet\/resolve-account$/, "Checked a bank account"],
    ["GET", /^\/account-name\/?$/, "Checked a recipient's name"],
    // Account
    ["POST", /^\/pin\/(set|change)$/, "Set their PIN"],
    ["POST", /^\/wallet\/pin\/(set|change)$/, "Set their PIN"],
    ["POST", /^\/pin\/forgot$/, "Asked to reset their PIN"],
    ["POST", /^\/pin\/verify$/, "Entered their PIN"],
    ["POST", /^\/identity\/bvn$/, "Submitted their BVN"],
    ["POST", /^\/identity\/proof-of-address$/, "Uploaded proof of address"],
    ["POST", /^\/identity\/transfer-details$/, "Saved transfer details"],
    ["POST", /^\/kyc\/me\/submit$/, "Submitted verification"],
    ["POST", /^\/kyc\/me\/documents\/[^/]+$/, "Uploaded a verification document"],
    ["POST", /^\/kyc\/upgrade-request$/, "Asked for a higher tier"],
    ["POST", /^\/beneficiaries\/?$/, "Saved a recipient"],
    ["PUT", /^\/beneficiaries\/[^/]+$/, "Changed a recipient"],
    ["DELETE", /^\/beneficiaries\/[^/]+$/, "Removed a recipient"],
    ["POST", /^\/payment-links\/?$/, "Made a payment link"],
    ["PATCH", /^\/payment-links\/[^/]+$/, "Changed a payment link"],
    ["DELETE", /^\/payment-links\/[^/]+$/, "Removed a payment link"],
    ["POST", /^\/support\/?$/, "Opened a support ticket"],
    ["POST", /^\/support\/[^/]+\/messages$/, "Messaged support"],
    ["POST", /^\/support\/assistant$/, "Asked the help assistant"],
    ["POST", /^\/bank-account-details(\/user)?\/?$/, "Saved a bank account"],
];

export const describeUserAction = (method: string, path: string) =>
    ACTIONS.find(([m, re]) => m === method && re.test(path))?.[2] ?? null;

/** The fields worth keeping from a request, and nothing else */
const KEEP = new Set([
    "amount", "localAmount", "sendingAmount", "fromAmount", "toAmount", "currency", "fromCurrency", "toCurrency",
    "country", "accountType", "channelType", "method", "network", "bankName", "bankCode", "purpose", "reason", "platform",
]);
/** Account and phone numbers: only the last 4 digits */
const MASK = new Set(["accountNumber", "momoNumber", "phoneNumber", "alipayNo", "account", "phone"]);

const mask = (v: unknown) => {
    const s = String(v ?? "").replace(/\s+/g, "");
    return s.length > 4 ? `•••${s.slice(-4)}` : s ? "•••" : "";
};

/** Picks the kept and masked fields, one level into nested objects (e.g. destination) */
export const pickDetails = (input: unknown): Record<string, unknown> | null => {
    const out: Record<string, unknown> = {};
    const walk = (obj: unknown, depth: number) => {
        if (!obj || typeof obj !== "object" || Array.isArray(obj) || depth > 2) return;
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
            if (v === null || v === undefined || v === "") continue;
            if (MASK.has(k)) out[k] = mask(v);
            else if (KEEP.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) out[k] = typeof v === "string" ? v.slice(0, 80) : v;
            else if (typeof v === "object") walk(v, depth + 1);
        }
    };
    walk(input, 0);
    return Object.keys(out).length ? out : null;
};

export const platformOf = (userAgent?: string) => {
    const ua = String(userAgent ?? "");
    if (!ua) return null;
    if (/okhttp|CFNetwork|Dalvik|ReactNative|SolutionPayApp/i.test(ua)) return "app";
    if (/Mobi|Android|iPhone/i.test(ua)) return "mobile web";
    return "web";
};

/** Quotes and checks repeat as people type: the same one is kept once a minute */
const recent = new Map<string, number>();
const REPEAT_MS = 60_000;

class UserActivityService {
    async record(entry: { userId: string; method: string; path: string; status: number; message?: string | null; input?: unknown; userAgent?: string }) {
        try {
            const action = describeUserAction(entry.method, entry.path);
            if (!action) return;
            const details = pickDetails(entry.input);
            if (entry.method === "GET" || /quote|resolve/.test(entry.path)) {
                const key = `${entry.userId}|${entry.path}|${entry.status}|${JSON.stringify(details)}`;
                const last = recent.get(key);
                if (last && Date.now() - last < REPEAT_MS) return;
                recent.set(key, Date.now());
                if (recent.size > 5000) for (const [k, at] of recent) if (Date.now() - at > REPEAT_MS) recent.delete(k);
            }
            await exec().insert(userActivity).values({
                userId: entry.userId,
                method: entry.method,
                path: entry.path.slice(0, 200),
                action,
                status: entry.status,
                message: entry.status >= 400 && entry.message ? String(entry.message).slice(0, 500) : null,
                details,
                platform: platformOf(entry.userAgent),
            });
        } catch (error: any) {
            logger.debug("User activity not recorded", { error: error?.message });
        }
    }

    /**
     * One customer's timeline, newest first: what they did and tried, their
     * transactions (failed and abandoned ones too), wallet deposits and
     * withdrawals, and sign-ins.
     */
    async timeline(userId: string, limit = 200) {
        if (!isUuid(userId)) return [];
        const max = Math.min(Math.max(limit, 1), 500);
        const [user, acts, txs, wallet, logins] = await Promise.all([
            exec().select({ createdAt: users.createdAt }).from(users).where(eq(users.id, userId)).limit(1),
            exec().select().from(userActivity).where(eq(userActivity.userId, userId)).orderBy(desc(userActivity.createdAt)).limit(max),
            exec().select({
                id: transactions.id, reference: transactions.reference, status: transactions.status, amount: transactions.amount,
                currency: transactions.currency, fromCurrency: transactions.fromCurrency, detailType: transactions.detailType,
                cancelReason: transactions.cancelReason, providerMessage: transactions.providerMessage, createdAt: transactions.createdAt,
            }).from(transactions).where(eq(transactions.user, userId)).orderBy(desc(transactions.createdAt)).limit(max),
            exec().select({
                id: walletTransactions.id, type: walletTransactions.type, status: walletTransactions.status, amount: walletTransactions.amount,
                currency: walletTransactions.currency, failureReason: walletTransactions.failureReason, createdAt: walletTransactions.createdAt,
                transactionId: walletTransactions.transactionId,
            }).from(walletTransactions).where(and(eq(walletTransactions.user, userId))).orderBy(desc(walletTransactions.createdAt)).limit(max),
            exec().select({ createdAt: refreshTokens.createdAt, userAgent: refreshTokens.userAgent }).from(refreshTokens)
                .where(eq(refreshTokens.userId, userId)).orderBy(desc(refreshTokens.createdAt)).limit(50),
        ]);

        type Item = { at: Date; kind: string; title: string; outcome: "ok" | "refused" | "failed" | "pending" | "info"; note?: string | null; details?: unknown; reference?: string; transactionId?: string; platform?: string | null };
        const items: Item[] = [];
        if (user[0]) items.push({ at: user[0].createdAt, kind: "account", title: "Signed up", outcome: "info" });
        for (const a of acts) {
            items.push({
                at: a.createdAt, kind: "attempt", title: a.action ?? `${a.method} ${a.path}`,
                outcome: a.status < 400 ? "ok" : a.status >= 500 ? "failed" : "refused",
                note: a.message, details: a.details, platform: a.platform,
            });
        }
        const word: Record<string, string> = { completed: "ok", failed: "failed", cancelled: "failed" };
        for (const t of txs) {
            const receive = t.currency === "NGN" && t.fromCurrency !== "NGN";
            items.push({
                at: t.createdAt, kind: "transaction",
                title: `${receive ? "Receive" : t.detailType === "exchange" ? "Exchange" : "Send"} ${receive ? t.fromCurrency : t.currency} ${toNumber(t.amount as any).toLocaleString("en-US")} · ${String(t.status).replace(/_/g, " ")}`,
                outcome: (word[t.status] ?? "pending") as Item["outcome"],
                note: t.status === "failed" || t.status === "cancelled" ? t.cancelReason || t.providerMessage : null,
                reference: t.reference, transactionId: t.id,
            });
        }
        for (const w of wallet) {
            if (w.transactionId || !["funding", "withdrawal"].includes(w.type)) continue;
            items.push({
                at: w.createdAt, kind: "wallet",
                title: `${w.type === "funding" ? "Deposited" : "Withdrew"} ${w.currency || "NGN"} ${toNumber(w.amount as any).toLocaleString("en-US")}`,
                outcome: w.status === "successful" ? "ok" : w.status === "failed" || w.status === "reversed" ? "failed" : "pending",
                note: w.failureReason,
            });
        }
        for (const l of logins) items.push({ at: l.createdAt, kind: "sign-in", title: "Signed in", outcome: "info", platform: platformOf(l.userAgent ?? undefined) });
        return items.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, max);
    }

    /** Kept 90 days */
    async deleteOlderThan(before: Date) {
        return (await exec().delete(userActivity).where(lt(userActivity.createdAt, before)).returning({ id: userActivity.id })).length;
    }
}

export default new UserActivityService();
