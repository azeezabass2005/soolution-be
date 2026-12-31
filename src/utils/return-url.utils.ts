import config from "../config/env.config";

/**
 * Where a payer lands back on our platform after paying with a provider
 * (YellowCard, Fincra, Spotflow). Every receive gets one: mobile money
 * collections fail without it. Only our own addresses are kept, so a request
 * can't send payers to another site.
 */
export const receiveReturnUrl = (params: { redirectUrl?: unknown; topUp?: boolean }): string => {
    const base = String(config.FRONTEND_URL || "").replace(/\/+$/, "");
    const asked = typeof params.redirectUrl === "string" ? params.redirectUrl.trim() : "";
    if (asked && base && (asked === base || asked.startsWith(`${base}/`) || asked.startsWith(`${base}?`))) return asked;
    return params.topUp ? `${base}/dashboard/user/wallet?topup=done` : `${base}/dashboard/user/payments`;
};

/**
 * A return to one of our payment link pages names the payment (?ref=), so a
 * payer who paid in another browser or app (their bank's or wallet's) still
 * lands on its status, and on the owner's thank-you page once it's done.
 * Any other address is left as it is.
 */
export const withPaymentRef = (address: string | undefined, reference: string): string | undefined => {
    if (!address || !reference) return address;
    const base = String(config.FRONTEND_URL || "").replace(/\/+$/, "");
    if (!base || !address.startsWith(`${base}/pay/`)) return address;
    try {
        const url = new URL(address);
        url.searchParams.set("ref", reference);
        return url.toString();
    } catch {
        return address;
    }
};
