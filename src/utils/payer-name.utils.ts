/**
 * A payer's name as a provider takes it. Payers often type one name
 * ("Precious"), and some providers refuse a name without a first and last
 * part; they don't check it against the wallet, so the one name is used for
 * both ("Precious Precious"). Only what's sent to the provider changes: the
 * name we keep and show is the one typed.
 */
export const providerPayerName = (name?: string | null): string => {
    const clean = String(name ?? "").replace(/\s+/g, " ").trim();
    if (!clean || clean.includes(" ")) return clean;
    return `${clean} ${clean}`;
};
