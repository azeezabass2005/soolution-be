import platformSettingsService from "./platform-settings.service";
import userRepository from "../repositories/user.repository";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import { routeIsOff } from "../common/operations";

/**
 * Currencies a super admin has turned off, for everyone or for particular
 * users. A currency that's off can't be sent, received, put on a payment
 * link, paid through one, or exchanged into or out of. Naira is always on.
 */
class CurrencyAccessService {
    /** Every currency that's off for this user (everyone's plus their own) */
    async offFor(userId?: string | null): Promise<Set<string>> {
        const [{ currencies }, user] = await Promise.all([
            platformSettingsService.getOperations(),
            userId ? userRepository.findById(userId) : Promise.resolve(undefined),
        ]);
        return new Set([...currencies.off, ...((user?.disabledCurrencies as string[] | undefined) ?? [])]);
    }

    /** Throws (403) when any of these currencies is off for the user */
    async assertOn(userId: string, ...currencies: Array<string | null | undefined>): Promise<void> {
        const wanted = currencies.map((c) => String(c ?? "").toUpperCase()).filter((c) => c && c !== "NGN");
        if (!wanted.length) return;
        const off = await this.offFor(userId);
        const blocked = wanted.find((c) => off.has(c));
        if (blocked) {
            throw errorResponseMessage.createError(403, `${blocked} isn't available on your account right now. Contact support if you need it.`, ErrorSeverity.LOW, { code: "CURRENCY_OFF", currency: blocked });
        }
    }

    /** Routes shown greyed out to everyone: listed, but can't be used */
    async greyed(): Promise<Set<string>> {
        return new Set((await platformSettingsService.getOperations()).currencies.greyed ?? []);
    }

    /**
     * Throws (403) when this way of moving money is off or greyed out: the currency, its
     * country (e.g. Burkina Faso for XOF), or sending / receiving it on its own.
     */
    async assertRouteOn(userId: string, direction: "send" | "receive", currency: string, country?: string | null): Promise<void> {
        const cur = String(currency || "").toUpperCase();
        if (!cur || cur === "NGN") return;
        const [off, greyed] = await Promise.all([this.offFor(userId), this.greyed()]);
        if (routeIsOff(off, direction, cur, country) || routeIsOff(greyed, direction, cur, country)) {
            const what = direction === "send" ? `Sending ${cur}` : `Receiving ${cur}`;
            throw errorResponseMessage.createError(403, `${what}${country ? ` (${country.toUpperCase()})` : ""} isn't available right now. Contact support if you need it.`, ErrorSeverity.LOW, { code: "CURRENCY_OFF", currency: cur, direction });
        }
    }
}

export default new CurrencyAccessService();
