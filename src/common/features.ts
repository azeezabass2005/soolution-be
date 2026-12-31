/**
 * User-facing features an admin can turn on for everyone, keep to beta
 * users, or turn off. The routes listed are refused (for non-admins) when the
 * feature isn't on for that user; reads stay open so history keeps working.
 */
export type FeatureMode = "on" | "beta" | "off";
export const FEATURE_MODES: FeatureMode[] = ["on", "beta", "off"];

export interface FeatureDef {
    key: string;
    label: string;
    description: string;
    routes: Array<{ method: string; path: RegExp }>;
    /** The mode until an admin sets one (on when not given) */
    defaultMode?: FeatureMode;
}

export const FEATURES: FeatureDef[] = [
    {
        key: "payment_links",
        label: "Payment links",
        description: "Creating a link a payer opens to pay the user.",
        routes: [{ method: "POST", path: /^\/payment-links\/?$/ }],
    },
    {
        key: "african_sends",
        label: "Sends to other African currencies",
        description: "Paying out in KES, ZAR, XOF and the other YellowCard currencies.",
        // The same sends through Fincra when an admin routes a currency there
        routes: [{ method: "POST", path: /^\/yellowcard\/?$/ }, { method: "POST", path: /^\/fincra\/?$/ }],
    },
    {
        key: "african_receives",
        label: "Receiving other African currencies",
        description: "Collecting KES, ZAR, XOF and the other YellowCard currencies into the naira wallet.",
        routes: [{ method: "POST", path: /^\/yellowcard\/collect\/?$/ }],
    },
    {
        key: "wallet_exchange",
        label: "Wallet exchange",
        description: "Opening other currency wallets and converting between them. Off until you open it.",
        routes: [{ method: "POST", path: /^\/wallet\/exchange(\/quote)?\/?$/ }],
        defaultMode: "off",
    },
    {
        key: "ghana_account",
        label: "Ghana bank account",
        description: "The user's own Ghana account number; money paid in lands in their naira wallet. Beta users only, plus anyone you turn it on for below.",
        routes: [{ method: "POST", path: /^\/ghana-account(\/name-requests)?\/?$/ }],
        defaultMode: "beta",
    },
    {
        key: "ghs_bank_send",
        label: "Ghana bank sends",
        description: "Sending cedis to a Ghana bank account (paid out by Fincra). Beta users only until you open it.",
        // Checked where the send is made (a bank destination), not by route
        routes: [],
        defaultMode: "beta",
    },
    {
        key: "marketplace",
        label: "Marketplace",
        description: "The Marketplace page in the user's menu.",
        routes: [],
    },
];

export const FEATURE_KEYS = FEATURES.map((f) => f.key);

/** The feature a request belongs to, if any */
export const featureOfRoute = (method: string, path: string): FeatureDef | undefined =>
    FEATURES.find((f) => f.routes.some((r) => r.method === method && r.path.test(path)));
