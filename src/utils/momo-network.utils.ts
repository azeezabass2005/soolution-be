/**
 * Picks the YellowCard network that matches the provider the user chose
 * (e.g. "Mpesa" → YellowCard's "M-PESA" network) instead of whichever
 * active network the API lists first.
 */

/** Words a provider is known by, keyed by the values the forms send */
const PROVIDER_ALIASES: Record<string, string[]> = {
    "mpesa": ["mpesa", "safaricom"],
    "airtel kenya": ["airtel"],
    "telkom kenya": ["telkom"],
    "mtn momo": ["mtn"],
    "telecel (vodafone)": ["telecel", "vodafone"],
    "airteltigo": ["airteltigo", "tigo", "airtel"],
    "orange money": ["orange"],
    "wave": ["wave"],
    "airtel uganda": ["airtel"],
    "vodacom": ["vodacom", "mpesa"],
    "tigo": ["tigo", "mixx", "yas"],
    "airtel tanzania": ["airtel"],
    "airtel rwanda": ["airtel"],
    "fnb": ["fnb"],
    "airtel zambia": ["airtel"],
    "airtel congo": ["airtel"],
    "airtel malawi": ["airtel"],
    "tnm mpamba": ["tnm", "mpamba"],
    "africell": ["africell"],
    "telebirr": ["telebirr", "ethio"],
    "mascom myzaka": ["mascom", "myzaka"],
    // CFA franc countries
    "moov money": ["moov", "flooz"],
    "free money": ["free"],
    "t-money": ["tmoney", "togocel", "yas"],
    "airtel money": ["airtel"],
};

/**
 * Networks YellowCard lists under a generic name, so they can't be found by
 * name. Botswana: Mascom MyZaka is listed as just "Mobile Money" (next to
 * Orange); YellowCard gave us its id (Dec 2026). Used for send and receive.
 */
const KNOWN_NETWORK_IDS: Record<string, { ids: string[]; label: string }> = {
    "mascom myzaka": { ids: ["1d6a7158-ba12-4db4-9ffe-9b2d3de79ea0"], label: "Mascom MyZaka" },
};

const knownFor = (provider?: string) => (provider ? KNOWN_NETWORK_IDS[provider.trim().toLowerCase()] : undefined);

/** What to call the network on receipts: our name for one YellowCard lists generically */
export const yellowCardNetworkLabel = (network: any): string | undefined => {
    const id = String(network?.id || "");
    const known = Object.values(KNOWN_NETWORK_IDS).find((k) => k.ids.includes(id));
    return known?.label || network?.name;
};

const squash = (value: unknown) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const aliasesFor = (provider: string) => {
    const known = PROVIDER_ALIASES[provider.trim().toLowerCase()];
    return (known || [provider]).map(squash).filter(Boolean);
};

const isType = (network: any, accountType: string) => {
    const kind = String(network?.accountNumberType || network?.type || "").toLowerCase();
    if (!kind) return true;
    if (accountType === "bank") return kind === "bank";
    return kind === "phone" || kind === "momo" || kind === "mobile";
};

/**
 * The network the user chose, or nothing when it can't be used.
 *
 * A chosen network that YellowCard lists as inactive is refused, never swapped
 * for another one: a phone number registered with MTN can't receive on
 * Airtel, and the money would sit stuck (Congo-Brazzaville, 27 Dec, MTN was
 * inactive and sends went out as Airtel). A name we don't recognise only falls
 * back when the country has a single network of that type, so there is no
 * other network it could mean. With no choice at all, the first active
 * network of the type is used, as before.
 */
export const pickYellowCardNetwork = (
    networks: any[],
    options: { accountType: string; provider?: string },
): any | undefined => {
    const all = (networks || []).filter(Boolean);
    const isActive = (n: any) => n?.status === "active";
    const allOfType = all.filter((n) => isType(n, options.accountType));
    const active = all.filter(isActive);
    const ofType = allOfType.filter(isActive);

    if (!options.provider) return ofType[0] || active[0];

    // A bank or network picked from our list sends YellowCard's network id itself
    const byId = all.find((n) => String(n.id) === options.provider);
    if (byId) return isActive(byId) ? byId : undefined;

    // A network YellowCard lists under a generic name: found by the id they gave us
    const known = knownFor(options.provider);
    const byKnownId = known && all.find((n) => known.ids.includes(String(n.id)));
    if (byKnownId) return isActive(byKnownId) ? byKnownId : undefined;

    const aliases = aliasesFor(options.provider);
    const named = (n: any) => {
        const name = squash(n?.name) + "|" + squash(n?.code);
        return aliases.some((alias) => name.includes(alias));
    };
    const matches = allOfType.filter(named);
    const matchesAny = matches.length ? matches : all.filter(named);
    if (matchesAny.length) return matchesAny.find(isActive);

    // Not a name we know: only safe when there's no other network it could be
    return allOfType.length === 1 && isActive(allOfType[0]) ? allOfType[0] : undefined;
};
