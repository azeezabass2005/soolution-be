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
