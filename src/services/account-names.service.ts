import { and, eq, sql } from "drizzle-orm";
import { knownAccounts, transactionDetails, transactions } from "../db/schema";
import { exec } from "../repositories/utils";
import { COUNTRY_DIAL_CODE, CURRENCY_COUNTRY } from "../common/payment-link.constants";
import ogatewayService from "./ogateway.service";
import logger from "../utils/logger.utils";

export type AccountKind = "momo" | "bank";

/** Ghana mobile money networks as OGateway's account query names them */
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
 * first from accounts paid or paid from successfully before, then from
 * OGateway's account lookup where it offers one (Ghana mobile money). The
 * app fills the name in and lets the user change it.
 */
class AccountNamesService {
    async lookup(input: { currency: string; kind?: AccountKind; number: string; network?: string; country?: string | null }): Promise<{ accountName: string; source: "history" | "provider" } | null> {
        const currency = String(input.currency || "").toUpperCase();
        const kind: AccountKind = input.kind === "bank" ? "bank" : "momo";
        const accountNumber = normalizeAccountNumber(currency, kind, input.number, input.country);
        if (accountNumber.length < 6) return null;

        const [known] = await exec().select().from(knownAccounts)
            .where(and(eq(knownAccounts.currency, currency), eq(knownAccounts.kind, kind), eq(knownAccounts.accountNumber, accountNumber)))
            .limit(1);
        if (known) return { accountName: known.accountName, source: "history" };

        // OGateway names Ghana mobile money wallets (its account query; it lists GHS and NGN)
        if (kind === "momo" && currency === "GHS" && input.network) {
            const code = GH_NETWORK.find(([pattern]) => pattern.test(input.network!))?.[1];
            if (!code) return null;
            try {
                const result = await ogatewayService.accountName({ currency, accountCode: code, accountNumber });
                const name = cleanName(result?.accountName);
                if (name) return { accountName: name, source: "provider" };
            } catch (error: any) {
                // Not found, rate-limited or not set up: the user types the name
                logger.info("Account name lookup: none from OGateway", { currency, status: error?.status, error: error?.message });
            }
        }
        return null;
    }

    /**
     * Remembers the account a completed transaction paid (or was paid from),
     * with the name on it. Best effort: never stops anything.
     */
    async learnFromTransaction(transactionId: string): Promise<void> {
        try {
            const [row] = await exec().select({ t: transactions, d: transactionDetails }).from(transactions)
                .leftJoin(transactionDetails, eq(transactionDetails.transactionId, transactions.id))
                .where(eq(transactions.id, transactionId)).limit(1);
            const t = row?.t;
            const d = row?.d;
            if (!t || !d || t.status !== "completed") return;
            // The foreign side: what was sent to, or received from
            const currency = String(t.fromCurrency === "NGN" ? t.currency : t.fromCurrency).toUpperCase();
            if (!currency || currency === "NGN" || currency === "RMB") return;
            const kind: AccountKind = d.institutionType === "bank" ? "bank" : "momo";
            const number = kind === "momo" ? (d.momoNumber || d.accountNumber) : d.accountNumber;
            const name = cleanName(kind === "momo" ? (d.momoName || d.accountName) : d.accountName);
            if (!number || name.length < 2) return;
            const accountNumber = normalizeAccountNumber(currency, kind, number, d.country);
            if (accountNumber.length < 6) return;
            const network = (kind === "momo" ? d.momoNetwork : d.bankName) || null;
            await exec().insert(knownAccounts)
                .values({ currency, kind, accountNumber, network, accountName: name, transactionId: t.id })
                .onConflictDoUpdate({
                    target: [knownAccounts.currency, knownAccounts.kind, knownAccounts.accountNumber],
                    set: { accountName: name, network: sql`coalesce(excluded.network, ${knownAccounts.network})`, transactionId: t.id, confirmedAt: new Date(), updatedAt: new Date() },
                });
        } catch (error: any) {
            logger.warn("Account names: couldn't remember an account", { transactionId, error: error?.message });
        }
    }
}

export default new AccountNamesService();
