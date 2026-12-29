import { promises as dns } from "dns";
import { isDisposableEmailDomain } from "disposable-email-domains-js";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import logger from "../utils/logger.utils";

/**
 * Temporary and fake email addresses can't open or use an account.
 *
 * Three checks, so a new alias of a temporary-mail service is caught too:
 *  1. the domain is on a maintained list of ~12,700 temporary-mail domains
 *     (guerrillamail, sharklasers, grr.la, mailinator, yopmail, ...) or a
 *     subdomain of one, or one we've added ourselves;
 *  2. it's a reserved test name (example.com, *.test, *.invalid, ...);
 *  3. at sign-up only: its mail servers (MX) belong to a temporary-mail
 *     service (guerrillamail's aliases all route through mail.guerrillamail.com),
 *     or it has no mail servers at all, so it can't receive our emails.
 *
 * Checks 1 and 2 need no network and also run at sign-in and on every
 * signed-in request, so accounts made before this can't be used either.
 */

/** Temporary-mail domains seen on our platform that a list might not have yet */
const OUR_BLOCKED_DOMAINS = new Set<string>([
    "guerrillamailblock.com", "guerrillamail.com", "guerrillamail.info", "guerrillamail.biz", "guerrillamail.de",
    "guerrillamail.net", "guerrillamail.org", "sharklasers.com", "grr.la", "pokemail.net", "spam4.me",
]);

const RESERVED_DOMAINS = new Set(["example.com", "example.net", "example.org", "test.com"]);
const RESERVED_ENDINGS = [".example", ".test", ".invalid", ".localhost", ".local", ".internal"];

export const DISPOSABLE_EMAIL_MESSAGE = "Use a permanent email address. Temporary or disposable email addresses can't be used with Solution Pay.";
const NO_MAIL_MESSAGE = "This email address can't receive emails. Check it, or use another one.";

export const emailDomain = (email: unknown): string =>
    String(email ?? "").trim().toLowerCase().split("@").pop()!.replace(/\.+$/, "");

const listed = (domain: string): boolean => {
    if (!domain) return false;
    if (isDisposableEmailDomain(domain)) return true;
    const parts = domain.split(".");
    // The domain or any parent of it (mail.guerrillamail.com → guerrillamail.com)
    for (let i = 0; i < parts.length - 1; i++) if (OUR_BLOCKED_DOMAINS.has(parts.slice(i).join("."))) return true;
    return false;
};

const reserved = (domain: string): boolean =>
    RESERVED_DOMAINS.has(domain) || RESERVED_ENDINGS.some((end) => domain === end.slice(1) || domain.endsWith(end));

/** Known temporary or fake, from the domain alone (no network) */
export function isBlockedEmail(email: unknown): boolean {
    const domain = emailDomain(email);
    return listed(domain) || reserved(domain);
}

type MxResolver = (domain: string) => Promise<{ exchange: string }[]>;

class EmailPolicyService {
    /** Swappable in tests */
    resolveMx: MxResolver = (domain) => dns.resolveMx(domain);
    private mxCache = new Map<string, { at: number; verdict: "ok" | "disposable" | "no-mail" }>();

    /** Refuses a known temporary or fake address (sign-in, resets, signed-in requests) */
    assertAllowed(email: unknown) {
        if (isBlockedEmail(email)) {
            throw errorResponseMessage.createError(403, DISPOSABLE_EMAIL_MESSAGE, ErrorSeverity.LOW, { code: "DISPOSABLE_EMAIL", issues: [{ path: "email", message: DISPOSABLE_EMAIL_MESSAGE }] });
        }
    }

    /** At sign-up: everything above, plus where the domain's mail actually goes */
    async assertCanRegister(email: unknown) {
        this.assertAllowed(email);
        const domain = emailDomain(email);
        const verdict = await this.mailServersVerdict(domain);
        if (verdict === "disposable") {
            logger.warn("Sign-up refused: email domain's mail servers belong to a temporary-mail service", { domain });
            throw errorResponseMessage.createError(400, DISPOSABLE_EMAIL_MESSAGE, ErrorSeverity.LOW, { code: "DISPOSABLE_EMAIL", issues: [{ path: "email", message: DISPOSABLE_EMAIL_MESSAGE }] });
        }
        if (verdict === "no-mail") {
            throw errorResponseMessage.createError(400, NO_MAIL_MESSAGE, ErrorSeverity.LOW, { code: "EMAIL_NO_MAIL", issues: [{ path: "email", message: NO_MAIL_MESSAGE }] });
        }
    }

    private async mailServersVerdict(domain: string): Promise<"ok" | "disposable" | "no-mail"> {
        const cached = this.mxCache.get(domain);
        if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.verdict;
        let verdict: "ok" | "disposable" | "no-mail";
        try {
            const records = await Promise.race([
                this.resolveMx(domain),
                new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("MX lookup timed out"), { code: "ETIMEOUT" })), 4000)),
            ]);
            const hosts = (records || []).map((r) => String(r?.exchange || "").toLowerCase().replace(/\.+$/, "")).filter(Boolean);
            if (!hosts.length) verdict = "no-mail";
            else verdict = hosts.some(listed) ? "disposable" : "ok";
        } catch (error: any) {
            // The domain doesn't exist or has no mail servers: it can't receive our emails
            if (error?.code === "ENOTFOUND" || error?.code === "ENODATA") verdict = "no-mail";
            else {
                // DNS trouble on our side: don't block a real customer over it
                logger.warn("Email domain check skipped: mail server lookup failed", { domain, code: error?.code });
                return "ok";
            }
        }
        this.mxCache.set(domain, { at: Date.now(), verdict });
        return verdict;
    }
}

export default new EmailPolicyService();
