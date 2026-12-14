import type { SmilePersonalInfo } from "../services/smile-id.service";

/**
 * The BVN record's name parts, as identity fields. Only when it has both a
 * first and a last name (otherwise there's nothing reliable to send Fincra).
 */
export const bvnNameParts = (info: SmilePersonalInfo | undefined): { firstName?: string; middleName?: string; lastName?: string } => {
    const first = info?.firstName?.trim();
    const last = info?.lastName?.trim();
    if (!first || !last) return {};
    return { firstName: first, lastName: last, ...(info?.otherNames?.trim() ? { middleName: info.otherNames.trim() } : {}) };
};

/**
 * The name to open a bank account number with. Fincra checks it against the
 * BVN field by field, so the BVN's own first and last name win over what the
 * user typed at sign-up (people often put a middle name as their last name).
 */
export const accountNameFor = (user: { firstName?: string | null; lastName?: string | null; identity?: { firstName?: string; lastName?: string } }) => {
    if (user.identity?.firstName && user.identity?.lastName) {
        return { firstName: user.identity.firstName, lastName: user.identity.lastName, source: "bvn" as const };
    }
    return { firstName: (user.firstName || "").trim(), lastName: (user.lastName || "").trim(), source: "profile" as const };
};

export type AccountNameSource = "bvn" | "bvn_full" | "profile" | "user";
export type AccountNameCandidate = { firstName: string; lastName: string; source: AccountNameSource };

/**
 * First/last name pairs to open an account number with, best guess first.
 * Fincra checks the pair against the BVN and says at once when it doesn't
 * match, so the caller tries them in turn. From: the BVN's own first and last
 * name; the full name on the BVN in the orders it's commonly written
 * ("SURNAME, FIRST MIDDLE", "FIRST MIDDLE SURNAME", "SURNAME FIRST MIDDLE");
 * then the name typed at sign-up, as typed and swapped.
 */
export const accountNameCandidates = (input: {
    bvn?: { firstName?: string | null; lastName?: string | null } | null;
    fullNames?: Array<string | null | undefined>;
    profile?: { firstName?: string | null; lastName?: string | null };
}, max = 7): AccountNameCandidate[] => {
    const out: AccountNameCandidate[] = [];
    const add = (first: string | undefined | null, last: string | undefined | null, source: AccountNameSource) => {
        const f = (first || "").trim().replace(/\s+/g, " ");
        const l = (last || "").trim().replace(/\s+/g, " ");
        if (!f || !l || sameName(f, l)) return;
        if (out.some((c) => sameName(c.firstName, f) && sameName(c.lastName, l))) return;
        out.push({ firstName: f, lastName: l, source });
    };
    add(input.bvn?.firstName, input.bvn?.lastName, "bvn");
    for (const full of input.fullNames ?? []) {
        const raw = (full || "").trim();
        if (!raw) continue;
        const comma = raw.indexOf(",");
        const words = raw.split(/[\s,]+/).filter(Boolean);
        if (words.length < 2) continue;
        const first = words[0], last = words[words.length - 1];
        // "OKAFOR, ADA CHIOMA": the surname comes before the comma
        if (comma > 0) add(raw.slice(comma + 1).trim().split(/\s+/)[0], raw.slice(0, comma).trim().split(/\s+/).pop(), "bvn_full");
        add(first, last, "bvn_full");
        add(last, first, "bvn_full");
        if (words.length >= 3) {
            add(words[1], first, "bvn_full");
            add(first, words[1], "bvn_full");
        }
    }
    add(input.profile?.firstName, input.profile?.lastName, "profile");
    add(input.profile?.lastName, input.profile?.firstName, "profile");
    return out.slice(0, max);
};

/** "ADA-OBI o'neil" → "Ada-Obi O'Neil": BVN records are usually all capitals */
export const nameCase = (value: string): string =>
    value.trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());

/** Whether two names are the same apart from case, accents, spacing and punctuation */
export const sameName = (a?: string | null, b?: string | null): boolean => {
    const norm = (v?: string | null) => (v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    return norm(a) === norm(b);
};
