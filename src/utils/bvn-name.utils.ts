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
    return { firstName: user.firstName || "", lastName: user.lastName || "", source: "profile" as const };
};

/** "ADA-OBI o'neil" → "Ada-Obi O'Neil": BVN records are usually all capitals */
export const nameCase = (value: string): string =>
    value.trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());

/** Whether two names are the same apart from case, accents, spacing and punctuation */
export const sameName = (a?: string | null, b?: string | null): boolean => {
    const norm = (v?: string | null) => (v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    return norm(a) === norm(b);
};
