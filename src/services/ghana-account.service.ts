import { and, desc, eq, sql } from "drizzle-orm";
import userActivityService from "./user-activity.service";
import { adjustUserRate } from "../common/user-rates";
import { accountNameRequests, ghanaAccountRequests, receiveAccounts, users } from "../db/schema";
import { INDUSTRIES } from "../common/kyc.constants";
import { exec, isUuid } from "../repositories/utils";
import { withTransaction } from "../db/transaction";
import userRepository from "../repositories/user.repository";
import spotflowService from "./spotflow.service";
import featuresService from "./features.service";
import platformSettingsService from "./platform-settings.service";
import inboxService from "./inbox.service";
import NotificationService from "../utils/notification.utils";
import { applyFeeRule } from "../common/pricing";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import config from "../config/env.config";
import logger from "../utils/logger.utils";

export const GHANA_ACCOUNT_FEATURE = "ghana_account";

/** Why a customer wants a Ghana account number (they pick one when asking for it) */
export const GHANA_ACCOUNT_PURPOSES = [
    "Receiving payments from my customers in Ghana",
    "Selling products or services online to Ghana",
    "Receiving from business partners or suppliers in Ghana",
    "Freelance or remote work for clients in Ghana",
    "Receiving from family and friends in Ghana",
    "Other",
] as const;

type AccessRequest = typeof ghanaAccountRequests.$inferSelect;
const requestView = (r: AccessRequest) => ({
    id: r.id, purpose: r.purpose, website: r.website, socialHandle: r.socialHandle, products: r.products, industry: r.industry,
    status: r.status, note: r.note, createdAt: r.createdAt, decidedAt: r.decidedAt,
});
const text = (raw: unknown, max: number) => String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, max + 1);
const PROVIDER = "spotflow";
const r2 = (n: number) => Math.round(n * 100) / 100;

export type ReceiveAccount = typeof receiveAccounts.$inferSelect;
type Who = { id: string; role?: number; betaTester?: boolean | null; featureGrants?: string[] | null; firstName?: string | null; lastName?: string | null };

/** Letters (any language), spaces and the usual business punctuation; 3 to 60 characters */
/** The provider's own words for a refusal (its message, then any field errors) */
export function providerReason(error: any): string {
    const body = error?.spotflow ?? error?.response?.data;
    const parts = [body?.errorMessage, body?.message, body?.error, body?.detail, ...(Array.isArray(body?.errors) ? body.errors.map((e: any) => e?.message ?? e) : [])]
        .filter((p) => typeof p === "string" && p.trim());
    return [...new Set(parts.length ? parts : [error?.message || "no reason given"])].join("; ").slice(0, 400);
}

export function cleanAccountName(raw: unknown): string {
    const name = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (name.length < 3) throw errorResponseMessage.payloadIncorrect("Enter the name for the account (at least 3 characters)");
    if (name.length > 60) throw errorResponseMessage.payloadIncorrect("The account name can be at most 60 characters");
    if (!/^[\p{L}\p{N} .,&'()-]+$/u.test(name)) throw errorResponseMessage.payloadIncorrect("Use letters, numbers, spaces and . , & ' ( ) - only in the account name");
    return name;
}

/**
 * The bank name as shown to customers. Affinity is a savings and loans
 * company, and payers' apps may list it that way, so we say so.
 */
export function displayBankName(raw: string | null | undefined): string | null {
    const name = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!name) return null;
    if (/affinity/i.test(name) && !/savings|s\s*&\s*l/i.test(name)) return `${name} (Savings & Loans)`;
    return name;
}

/** What the customer sees of an account (no provider details) */
const view = (a: ReceiveAccount) => ({
    id: a.id,
    currency: a.currency,
    accountNumber: a.accountNumber,
    accountName: a.accountName,
    bankName: displayBankName(a.bankName),
    createdAt: a.createdAt,
});

/**
 * A customer's own Ghana account number (a permanent account at Spotflow).
 * Payers transfer cedis to it from any Ghanaian bank; the customer's naira
 * wallet is credited at the admin's rate less the fee (transaction.service
 * handleGhanaAccountCredit). Only for beta users and the users an admin turns
 * it on for. The name is set once; changing it is a request an admin decides,
 * and an approved change opens a new account (the provider can't rename one).
 */
class GhanaAccountService {
    private notifications = new NotificationService();

    /** The account paid into, whoever it belongs to now (any status) */
    /** Every account number we've given out (replaced ones still take payments), newest first */
    async allForSync(limit = 200): Promise<ReceiveAccount[]> {
        return exec().select().from(receiveAccounts).where(eq(receiveAccounts.provider, PROVIDER)).orderBy(desc(receiveAccounts.createdAt)).limit(limit);
    }

    /**
     * Each account's balance at the provider, read 8 at a time (null when it
     * couldn't be read). Slow with many accounts, so it's asked for on its own.
     */
    async balances(limit = 500): Promise<Array<{ id: string; accountNumber: string; accountName: string; status: string; balance: number | null; available: number | null }>> {
        const accounts = await this.allForSync(limit);
        const rows: Array<{ id: string; accountNumber: string; accountName: string; status: string; balance: number | null; available: number | null }> = [];
        for (let i = 0; i < accounts.length; i += 8) {
            rows.push(...await Promise.all(accounts.slice(i, i + 8).map(async (a) => {
                const base = { id: a.id, accountNumber: a.accountNumber, accountName: a.accountName, status: a.status };
                try {
                    const b: any = await spotflowService.accountBalance(a.providerAccountId);
                    return { ...base, balance: Number(b?.balance ?? 0), available: Number(b?.availableBalance ?? b?.balance ?? 0) };
                } catch {
                    return { ...base, balance: null, available: null };
                }
            })));
        }
        return rows;
    }

    /** One of our Ghana accounts by our own id */
    async byId(id: string): Promise<ReceiveAccount | undefined> {
        if (!isUuid(id)) return undefined;
        const [row] = await exec().select().from(receiveAccounts)
            .where(and(eq(receiveAccounts.provider, PROVIDER), eq(receiveAccounts.id, id))).limit(1);
        return row;
    }

    async byProviderAccount(providerAccountId: string): Promise<ReceiveAccount | undefined> {
        if (!providerAccountId) return undefined;
        const [row] = await exec().select().from(receiveAccounts)
            .where(and(eq(receiveAccounts.provider, PROVIDER), eq(receiveAccounts.providerAccountId, providerAccountId))).limit(1);
        return row;
    }

    async activeFor(userId: string): Promise<ReceiveAccount | undefined> {
        const [row] = await exec().select().from(receiveAccounts)
            .where(and(eq(receiveAccounts.user, userId), eq(receiveAccounts.currency, "GHS"), eq(receiveAccounts.status, "active"))).limit(1);
        return row;
    }

    /** The naira one payment of `ghs` cedis brings in, at today's settings */
    async price(ghs: number) {
        const { ghanaAccount } = await platformSettingsService.getOperations();
        // The account owner's own rate change, when the credit is worked out for them
        const rate = adjustUserRate(ghanaAccount.rate, "receive", "GHS");
        const grossNgn = r2(ghs * rate);
        const feeNgn = applyFeeRule(ghanaAccount.fee, grossNgn);
        return { rate, grossNgn, feeNgn, netNgn: r2(grossNgn - feeNgn), fee: ghanaAccount.fee };
    }

    /** For the customer's page */
    async status(user: Who) {
        const [allowed, ops, account] = await Promise.all([
            featuresService.has(GHANA_ACCOUNT_FEATURE, user),
            platformSettingsService.getOperations(),
            this.activeFor(user.id),
        ]);
        if (!allowed && !account) {
            // Not open to them yet: they can ask for it
            const [latest] = await exec().select().from(ghanaAccountRequests)
                .where(eq(ghanaAccountRequests.user, user.id)).orderBy(desc(ghanaAccountRequests.createdAt)).limit(1);
            return {
                allowed: false as const,
                accessRequest: latest ? requestView(latest) : null,
                options: { purposes: GHANA_ACCOUNT_PURPOSES, industries: INDUSTRIES },
            };
        }
        const [pending] = account
            ? await exec().select().from(accountNameRequests)
                .where(eq(accountNameRequests.account, account.id)).orderBy(desc(accountNameRequests.createdAt)).limit(1)
            : [];
        return {
            allowed,
            /** New accounts can be opened right now */
            available: spotflowService.staticAccountsAvailable && ops.ghanaAccount.rate > 0,
            account: account ? view(account) : null,
            rate: ops.ghanaAccount.rate || null,
            fee: ops.ghanaAccount.fee,
            nameRequest: pending ? { id: pending.id, requestedName: pending.requestedName, reason: pending.reason, status: pending.status, note: pending.note, createdAt: pending.createdAt, decidedAt: pending.decidedAt } : null,
            suggestedName: `${user.firstName ?? ""} ${user.lastName ?? ""}`.replace(/\s+/g, " ").trim(),
        };
    }

    private assertCanOpen = async () => {
        const { ghanaAccount } = await platformSettingsService.getOperations();
        if (!spotflowService.staticAccountsAvailable || !(ghanaAccount.rate > 0)) {
            throw errorResponseMessage.createError(503, "Ghana account numbers aren't available right now. Please try again later.", ErrorSeverity.LOW, { code: "GHANA_ACCOUNT_UNAVAILABLE" });
        }
    };

    /** Opens the provider's account for `name` and returns what it gave */
    private async openAtProvider(name: string) {
        // Swept into our main GHS balance automatically; customers are still credited from each payment
        let account: any = await spotflowService.createStaticAccount("GHS", name, { autoSweep: true });
        const providerAccountId = String(account?.id || "");
        const numberOf = (a: any) => String(a?.accountNumber || a?.accountDetails?.accountNumber || "");
        // Since 27 Dec Spotflow can answer the create without the number; it
        // may be issued moments later, so ask for the account a few times
        for (let attempt = 0; providerAccountId && !numberOf(account) && attempt < 3; attempt++) {
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            try {
                account = { ...account, ...(await spotflowService.getStaticAccount(providerAccountId)) };
            } catch (error: any) {
                logger.warn("Spotflow account lookup failed", { providerAccountId, error: error?.message });
            }
        }
        const accountNumber = numberOf(account);
        if (!providerAccountId) throw new Error("No account was returned");
        if (!accountNumber) throw new Error(`Spotflow opened account ${providerAccountId} but gave no account number`);
        return {
            providerAccountId,
            accountNumber,
            accountName: String(account?.accountDetails?.accountName || account?.accountName || name),
            bankName: String(account?.accountDetails?.bankName || account?.bankName || "") || null,
            raw: account,
        };
    }

    /** The customer opens their account with the name they chose */
    async create(user: Who, rawName: unknown) {
        await featuresService.assert(GHANA_ACCOUNT_FEATURE, user);
        const name = cleanAccountName(rawName);
        await this.assertCanOpen();
        if (await this.activeFor(user.id)) throw errorResponseMessage.createError(409, "You already have a Ghana account number.", ErrorSeverity.LOW);
        let opened: Awaited<ReturnType<GhanaAccountService["openAtProvider"]>>;
        try {
            opened = await this.openAtProvider(name);
        } catch (error: any) {
            const reason = providerReason(error);
            logger.error("Ghana account could not be opened", { userId: user.id, error: reason, status: error?.status });
            // Kept on the customer's activity timeline for admins: the log rolls over within hours
            void userActivityService.record({ userId: user.id, method: "POST", path: "/ghana-account", status: Number(error?.status) || 502, message: `Provider refused: ${reason}` });
            throw errorResponseMessage.createError(503, "We couldn't create your account number right now. Please try again in a few minutes.", ErrorSeverity.HIGH);
        }
        try {
            const [row] = await exec().insert(receiveAccounts).values({
                user: user.id, currency: "GHS", provider: PROVIDER, providerAccountId: opened.providerAccountId,
                accountNumber: opened.accountNumber, accountName: opened.accountName, bankName: opened.bankName,
            }).returning();
            logger.info("Ghana account opened", { userId: user.id, accountId: row.id });
            return view(row);
        } catch (error: any) {
            // Two taps at once: the provider made a second account we can't keep track of
            logger.error("CRITICAL: Ghana account opened at the provider but not saved", { userId: user.id, providerAccountId: opened.providerAccountId, accountNumber: opened.accountNumber, error: error?.message });
            const existing = await this.activeFor(user.id);
            if (existing) return view(existing);
            throw error;
        }
    }

    /** The customer asks for a new name, saying why */
    async requestNameChange(user: Who, rawName: unknown, rawReason: unknown) {
        const account = await this.activeFor(user.id);
        if (!account) throw errorResponseMessage.resourceNotFound("Account");
        const name = cleanAccountName(rawName);
        const reason = String(rawReason ?? "").replace(/\s+/g, " ").trim();
        if (reason.length < 5) throw errorResponseMessage.payloadIncorrect("Tell us why you want a replacement");
        if (reason.length > 500) throw errorResponseMessage.payloadIncorrect("Keep the reason under 500 characters");
        if (name.toLowerCase() === account.accountName.toLowerCase()) throw errorResponseMessage.payloadIncorrect("That's already the account's name");
        try {
            const [row] = await exec().insert(accountNameRequests).values({
                user: user.id, account: account.id, currentName: account.accountName, requestedName: name, reason,
            }).returning();
            Promise.resolve().then(() => this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
                title: "Account replacement requested",
                message: `A customer asked to replace their Ghana account "${account.accountName}" with a new one named "${name}". Reason: ${reason}`,
                type: "account.name_request",
                permission: "users.account_controls",
                actionUrl: `${config.FRONTEND_URL}/dashboard/admin/platform-controls`,
                buttonText: "Review it",
            } as any, config.ADMIN_PHONE_NUMBERS)).catch(() => undefined);
            return { id: row.id, requestedName: row.requestedName, reason: row.reason, status: row.status, createdAt: row.createdAt };
        } catch (error: any) {
            if (String(error?.cause?.code ?? error?.code) === "23505") throw errorResponseMessage.createError(409, "You already have an account replacement request waiting for review.", ErrorSeverity.LOW);
            throw error;
        }
    }

    /** The customer asks for a Ghana account number: what it's for, where they sell, what, and their industry */
    async requestAccess(user: Who & { email?: string | null }, body: any) {
        if (await featuresService.has(GHANA_ACCOUNT_FEATURE, user)) throw errorResponseMessage.createError(409, "You can already get a Ghana account number.", ErrorSeverity.LOW);
        const purpose = text(body?.purpose, 200);
        const website = text(body?.website, 200) || null;
        const socialHandle = text(body?.socialHandle, 200) || null;
        const products = text(body?.products, 500);
        const industry = text(body?.industry, 120);
        if (!(GHANA_ACCOUNT_PURPOSES as readonly string[]).includes(purpose)) throw errorResponseMessage.payloadIncorrect("Choose what the account is for");
        if (!website && !socialHandle) throw errorResponseMessage.payloadIncorrect("Add your website or a social media handle, so we can see your business");
        if ((website?.length ?? 0) > 200 || (socialHandle?.length ?? 0) > 200) throw errorResponseMessage.payloadIncorrect("Keep the website and handle under 200 characters");
        if (products.length < 3) throw errorResponseMessage.payloadIncorrect("Tell us what you sell");
        if (products.length > 500) throw errorResponseMessage.payloadIncorrect("Keep what you sell under 500 characters");
        if (!(INDUSTRIES as readonly string[]).includes(industry)) throw errorResponseMessage.payloadIncorrect("Choose your industry");
        try {
            const [row] = await exec().insert(ghanaAccountRequests).values({ user: user.id, purpose, website, socialHandle, products, industry }).returning();
            Promise.resolve().then(() => this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
                title: "Ghana account requested",
                message: `${[user.firstName, user.lastName].filter(Boolean).join(" ") || "A customer"} asked for a Ghana account number. Purpose: ${purpose}. Sells: ${products} (${industry}).`,
                type: "ghana_account.request",
                permission: "users.account_controls",
                actionUrl: `${config.FRONTEND_URL}/dashboard/admin/platform-controls`,
                buttonText: "Review it",
            } as any, config.ADMIN_PHONE_NUMBERS)).catch(() => undefined);
            logger.info("Ghana account requested", { userId: user.id, requestId: row.id });
            return requestView(row);
        } catch (error: any) {
            if (String(error?.cause?.code ?? error?.code) === "23505") throw errorResponseMessage.createError(409, "Your request is already waiting for review.", ErrorSeverity.LOW);
            throw error;
        }
    }

    /** Approve (the account is turned on for them) or reject (with a note they see) */
    async decideAccess(requestId: string, approve: boolean, by: string, rawNote?: unknown) {
        if (!isUuid(requestId)) throw errorResponseMessage.resourceNotFound("Request");
        const note = text(rawNote, 300);
        if (!approve && note.length < 3) throw errorResponseMessage.payloadIncorrect("Say why it's rejected (the customer sees it)");
        const [request] = await exec().update(ghanaAccountRequests)
            .set({ status: approve ? "approved" : "rejected", decidedBy: by, decidedAt: new Date(), note: note || null, updatedAt: new Date() })
            .where(and(eq(ghanaAccountRequests.id, requestId), eq(ghanaAccountRequests.status, "pending"))).returning();
        if (!request) throw errorResponseMessage.createError(409, "Someone has already decided this one.", ErrorSeverity.LOW);
        if (approve) {
            try {
                await this.grantUser(request.user, true, by);
            } catch (error) {
                await exec().update(ghanaAccountRequests).set({ status: "pending", decidedBy: null, decidedAt: null, note: null }).where(eq(ghanaAccountRequests.id, request.id));
                throw error;
            }
        } else {
            await inboxService.toUser(request.user, {
                type: "feature.ghana_account_declined",
                title: "Your Ghana account request wasn't approved",
                body: note,
                link: "/dashboard/user/ghana-account",
            }).catch(() => undefined);
        }
        logger.info("Ghana account request decided", { requestId, approve, by });
        return { request: requestView(request) };
    }

    // ─────────────── Admin ───────────────

    async overview() {
        const accounts = await exec().select({ account: receiveAccounts, email: users.email, firstName: users.firstName, lastName: users.lastName })
            .from(receiveAccounts).innerJoin(users, eq(users.id, receiveAccounts.user))
            .orderBy(desc(receiveAccounts.createdAt)).limit(500);
        const requests = await exec().select({ request: accountNameRequests, email: users.email })
            .from(accountNameRequests).innerJoin(users, eq(users.id, accountNameRequests.user))
            .orderBy(desc(accountNameRequests.createdAt)).limit(100);
        const granted = await exec().select({ id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName })
            .from(users).where(sql`${GHANA_ACCOUNT_FEATURE} = any(${users.featureGrants})`).orderBy(users.email);
        const mode = (await featuresService.modes())[GHANA_ACCOUNT_FEATURE];
        const accessRequests = await exec().select({ request: ghanaAccountRequests, email: users.email, firstName: users.firstName, lastName: users.lastName })
            .from(ghanaAccountRequests).innerJoin(users, eq(users.id, ghanaAccountRequests.user))
            .orderBy(sql`${ghanaAccountRequests.status} = 'pending' desc`, desc(ghanaAccountRequests.createdAt)).limit(200);
        const name = (u: { firstName: string | null; lastName: string | null }) => [u.firstName, u.lastName].filter(Boolean).join(" ");
        return {
            mode,
            available: spotflowService.staticAccountsAvailable,
            users: granted.map((u) => ({ id: u.id, email: u.email, name: name(u) })),
            accounts: accounts.map((r) => ({ ...view(r.account), status: r.account.status, user: { id: r.account.user, email: r.email, name: name(r) } })),
            requests: requests.map((r) => ({ ...r.request, email: r.email })),
            accessRequests: accessRequests.map((r) => ({ ...requestView(r.request), user: { id: r.request.user, email: r.email, name: name(r) } })),
        };
    }

    /** Turns the account on (or off) for one user, found by email */
    async grant(email: unknown, on: boolean, by: string) {
        const user = await userRepository.findByEmail(String(email ?? "").trim());
        if (!user) throw errorResponseMessage.createError(404, "No user has that email", ErrorSeverity.LOW);
        return this.grantUser(user.id, on, by);
    }

    private async grantUser(userId: string, on: boolean, by: string) {
        const user = await userRepository.findById(userId);
        if (!user) throw errorResponseMessage.resourceNotFound("User");
        await exec().update(users).set({
            featureGrants: on
                ? sql`array(select distinct unnest(array_append(${users.featureGrants}, ${GHANA_ACCOUNT_FEATURE})))`
                : sql`array_remove(${users.featureGrants}, ${GHANA_ACCOUNT_FEATURE})`,
        }).where(eq(users.id, user.id));
        logger.info("Ghana account access changed", { userId: user.id, on, by });
        if (on) {
            await inboxService.toUser(user.id, {
                type: "feature.ghana_account",
                title: "You can now get a Ghana account number",
                body: "Payers in Ghana can send cedis to your own account number, and it lands in your naira wallet.",
                link: "/dashboard/user/ghana-account",
            }).catch(() => undefined);
        }
        return { id: user.id, email: user.email, on };
    }

    /** Approve (a new account with the new name replaces the old) or reject (with a note the customer sees) */
    async decide(requestId: string, approve: boolean, by: string, rawNote?: unknown) {
        if (!isUuid(requestId)) throw errorResponseMessage.resourceNotFound("Request");
        const note = String(rawNote ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
        if (!approve && note.length < 3) throw errorResponseMessage.payloadIncorrect("Say why it's rejected (the customer sees it)");
        // Claim it first so two admins can't both act
        const [request] = await exec().update(accountNameRequests)
            .set({ status: approve ? "approved" : "rejected", decidedBy: by, decidedAt: new Date(), note: note || null, updatedAt: new Date() })
            .where(and(eq(accountNameRequests.id, requestId), eq(accountNameRequests.status, "pending"))).returning();
        if (!request) throw errorResponseMessage.createError(409, "Someone has already decided this one.", ErrorSeverity.LOW);

        if (!approve) {
            await inboxService.toUser(request.user, {
                type: "account.name_rejected",
                title: "Your account replacement wasn't approved",
                body: `We kept "${request.currentName}". ${note}`,
                link: "/dashboard/user/ghana-account",
            }).catch(() => undefined);
            return { request };
        }

        let opened: Awaited<ReturnType<GhanaAccountService["openAtProvider"]>>;
        try {
            await this.assertCanOpen();
            opened = await this.openAtProvider(request.requestedName);
        } catch (error: any) {
            // Back to pending so it can be approved again
            await exec().update(accountNameRequests).set({ status: "pending", decidedBy: null, decidedAt: null, note: null }).where(eq(accountNameRequests.id, request.id));
            logger.error("Renamed Ghana account could not be opened", { requestId, error: error?.message });
            throw errorResponseMessage.createError(503, `The new account couldn't be created: ${error?.message ?? "no answer"}. The request is still pending; try again.`, ErrorSeverity.HIGH);
        }
        const account = await withTransaction(async (tx) => {
            const [old] = await tx.update(receiveAccounts).set({ status: "replaced", updatedAt: new Date() })
                .where(and(eq(receiveAccounts.id, request.account), eq(receiveAccounts.status, "active"))).returning();
            const [created] = await tx.insert(receiveAccounts).values({
                user: request.user, currency: "GHS", provider: PROVIDER, providerAccountId: opened.providerAccountId,
                accountNumber: opened.accountNumber, accountName: opened.accountName, bankName: opened.bankName,
            }).returning();
            if (old) await tx.update(receiveAccounts).set({ replacedBy: created.id }).where(eq(receiveAccounts.id, old.id));
            return created;
        });
        logger.info("Ghana account renamed (new account)", { requestId, userId: request.user, accountId: account.id, by });
        await inboxService.toUser(request.user, {
            type: "account.name_approved",
            title: "Your replacement account is ready",
            body: `Your new account number is ${account.accountNumber}, in the name "${account.accountName}". Give payers the new number; money sent to the old one still reaches you.`,
            link: "/dashboard/user/ghana-account",
        }).catch(() => undefined);
        return { request, account: view(account) };
    }
}

export default new GhanaAccountService();
