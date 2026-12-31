import { and, eq, sql } from "drizzle-orm";
import { knownAccounts, transactionDetails, transactions } from "../db/schema";
import { exec } from "../repositories/utils";
import { COUNTRY_DIAL_CODE, CURRENCY_COUNTRY, YELLOWCARD_FLOW_CURRENCIES, ycCountryFor } from "../common/payment-link.constants";
import yellowCardService from "./yellowcard.service";
import { pickYellowCardNetwork } from "../utils/momo-network.utils";
import fincraService from "./fincra.service";
import logger from "../utils/logger.utils";

export type AccountKind = "momo" | "bank";

/** Where Fincra names mobile money wallets (Ghana; Kenya and the CFA countries as it adds them) */
const FINCRA_MOMO_NAMES = new Set(["GHS", "KES", "XAF", "XOF", "UGX", "ZMW", "RWF", "TZS"]);
/** Our Ghana network codes as people may send them */
const GH_NETWORK: Array<[RegExp, string]> = [[/mtn/i, "MTN"], [/vod|telecel/i, "VOD"], [/airtel|tigo|^atm$/i, "ATM"]];

/**
 * A number in one stored form: digits only, and a mobile number in
 * international form (0244… in Ghana → 233244…), so it matches however it
 * was typed.
 */
export function normalizeAccountNumber(currency: string, kind: AccountKind, number: string, country?: string | null): string {
    const digits = String(number || "").replace(/\D/g, "");
    if (kind !== "momo" || !digits) return digits;
    const where = (country || CURRENCY_COUNTRY[currency.toUpperCase()] || "").toUpperCase();
    const dial = (COUNTRY_DIAL_CODE[where] || "").replace(/\D/g, "");
    if (!dial || digits.startsWith(dial)) return digits;
    // Côte d'Ivoire, Benin and Congo numbers keep their leading 0 after the code
    return `${dial}${KEEPS_LEADING_ZERO.has(where) ? digits : digits.replace(/^0+/, "")}`;
}

const KEEPS_LEADING_ZERO = new Set(["CI", "BJ", "CG"]);

const cleanName = (name: unknown) => String(name ?? "").replace(/\s+/g, " ").trim();

/**
 * The name on a mobile money wallet (or bank account) when it's typed:
 * first from the providers' live lookups (Fincra, then YellowCard, mobile
 * money), then from accounts paid or paid from successfully before. The
 * app fills the name in and lets the user change it.
 */
class AccountNamesService {
    async lookup(input: { currency: string; kind?: AccountKind; number: string; network?: string; country?: string | null }): Promise<{ accountName: string; source: "history" | "provider" } | null> {
        const currency = String(input.currency || "").toUpperCase();
        const kind: AccountKind = input.kind === "bank" ? "bank" : "momo";
        const accountNumber = normalizeAccountNumber(currency, kind, input.number, input.country);
        if (accountNumber.length < 6) return null;

        // The provider's live answer first: it's the name on the account today
        // Fincra names mobile money wallets (OGateway, which did Ghana, has stopped trading)
        if (kind === "momo" && FINCRA_MOMO_NAMES.has(currency) && input.network) {
            try {
                const country = (input.country || CURRENCY_COUNTRY[currency] || "").toUpperCase();
                const mobileMoneyCode = currency === "GHS"
                    ? await fincraService.ghsMobileMoneyCode(GH_NETWORK.find(([pattern]) => pattern.test(input.network!))?.[1] ?? input.network)
                    : await fincraService.mobileMoneyCode(country, currency, input.network);
                const result = await fincraService.resolveAccount({ currency, accountNumber, mobileMoneyCode });
                const name = cleanName(result?.accountName);
                if (name) return { accountName: name, source: "provider" };
            } catch (error: any) {
                // Not found or not offered there: the user types the name
                logger.info("Account name lookup: none from Fincra", { currency, status: error?.status, error: error?.message });
            }
        }

        // Then YellowCard's wallet check, for its countries (Botswana, Malawi, DR Congo… and where Fincra had no name)
        if (kind === "momo" && input.network && (YELLOWCARD_FLOW_CURRENCIES as readonly string[]).includes(currency)) {
            const name = await this.yellowCardName(currency, accountNumber, input.network, input.country);
            if (name) return { accountName: name, source: "provider" };
        }

        // No live answer: the name from an earlier successful payment to or from this account
        const [known] = await exec().select().from(knownAccounts)
            .where(and(eq(knownAccounts.currency, currency), eq(knownAccounts.kind, kind), eq(knownAccounts.accountNumber, accountNumber)))
            .limit(1);
        if (known) return { accountName: known.accountName, source: "history" };
        return null;
    }

    /** The wallet's name from YellowCard, by the network's YellowCard id; null when it has none (never throws) */
    private async yellowCardName(currency: string, accountNumber: string, network: string, country?: string | null): Promise<string | null> {
        try {
            const where = ycCountryFor(currency, country);
            if (!where) return null;
            const data: any = await yellowCardService.getNetworks(where);
            const networks: any[] = Array.isArray(data?.networks) ? data.networks : Array.isArray(data) ? data : [];
            const picked = pickYellowCardNetwork(networks, { accountType: "momo", provider: network });
            if (!picked?.id) return null;
            const result: any = await yellowCardService.resolveMobileMoneyAccount(`+${accountNumber}`, String(picked.id), where, { quiet: true });
            return cleanName(result?.accountName ?? result?.account_name ?? result?.name) || null;
        } catch (error: any) {
            // Not found, or YellowCard doesn't name wallets there: the user types the name
            logger.info("Account name lookup: none from YellowCard", { currency, status: error?.response?.status, error: error?.response?.data?.message || error?.message });
            return null;
        }
    }

    /**
     * Remembers the account a transaction paid (or was paid from), with the
     * name on it. A completed transaction confirms it (and replaces what was
     * there); one that's only been submitted records what the user typed,
     * which never replaces a confirmed name. Best effort: never stops anything.
     */
    async learnFromTransaction(transactionId: string, options: { confirmed?: boolean } = {}): Promise<void> {
        const confirmed = options.confirmed ?? true;
        try {
            const [row] = await exec().select({ t: transactions, d: transactionDetails }).from(transactions)
                .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
                .where(eq(transactions.id, transactionId)).limit(1);
            const t = row?.t;
            const d = row?.d;
            if (!t || !d) return;
            if (confirmed && t.status !== "completed") return;
            if (!confirmed && (t.status === "failed" || t.status === "cancelled")) return;
            // The foreign side: what was sent to, or received from
            const currency = String(t.fromCurrency === "NGN" ? t.currency : t.fromCurrency).toUpperCase();
            if (!currency || currency === "NGN" || currency === "RMB") return;
            const kind: AccountKind = d.institutionType === "bank" ? "bank" : "momo";
            await this.remember({
                currency,
                kind,
                number: kind === "momo" ? (d.momoNumber || d.accountNumber) : d.accountNumber,
                name: kind === "momo" ? (d.momoName || d.accountName) : d.accountName,
                network: (kind === "momo" ? d.momoNetwork : d.bankName) || null,
                country: d.country,
                transactionId: confirmed ? t.id : null,
            });
        } catch (error: any) {
            logger.warn("Account names: couldn't remember an account", { transactionId, error: error?.message });
        }
    }

    /**
     * Remembers a number and the name typed for it (a saved beneficiary, a
     * payment just submitted). With `transactionId` it's confirmed by a
     * completed payment and always wins; without, it's only what someone typed
     * and never replaces a confirmed name.
     */
    async remember(input: { currency: string; kind: AccountKind; number?: string | null; name?: string | null; network?: string | null; country?: string | null; transactionId?: string | null }): Promise<void> {
        try {
            const currency = String(input.currency || "").toUpperCase();
            if (!/^[A-Z]{3}$/.test(currency) || currency === "NGN" || currency === "RMB") return;
            const name = cleanName(input.name);
            if (!input.number || name.length < 2) return;
            const accountNumber = normalizeAccountNumber(currency, input.kind, input.number, input.country);
            if (accountNumber.length < 6) return;
            const network = input.network ? String(input.network).slice(0, 80) : null;
            const transactionId = input.transactionId ?? null;
            const base = exec().insert(knownAccounts).values({ currency, kind: input.kind, accountNumber, network, accountName: name, transactionId });
            if (transactionId) {
                await base.onConflictDoUpdate({
                    target: [knownAccounts.currency, knownAccounts.kind, knownAccounts.accountNumber],
                    set: { accountName: name, network: sql`coalesce(excluded.network, ${knownAccounts.network})`, transactionId, confirmedAt: new Date(), updatedAt: new Date() },
                });
            } else {
                // Typed: only replaces another typed name, never one a completed payment confirmed
                await base.onConflictDoUpdate({
                    target: [knownAccounts.currency, knownAccounts.kind, knownAccounts.accountNumber],
                    set: { accountName: name, network: sql`coalesce(excluded.network, ${knownAccounts.network})`, updatedAt: new Date() },
                    setWhere: sql`${knownAccounts.transactionId} is null`,
                });
            }
        } catch (error: any) {
            logger.warn("Account names: couldn't remember an account", { currency: input.currency, error: error?.message });
        }
    }
}

export default new AccountNamesService();
