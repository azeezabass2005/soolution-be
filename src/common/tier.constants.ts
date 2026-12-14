/**
 * Account tiers. Every user starts Unverified (no transactions); verifying
 * their BVN moves them to Tier 1. Individuals then request Tier 2 and Tier 3
 * in turn; from any of them a user can apply as a Business or Institution.
 * Each tier has a daily transaction limit in NGN.
 * Limits are admin-editable in platform settings; these are the defaults.
 */

export const USER_TIER = {
    UNVERIFIED: 0,
    /** Individuals: Tier 1 (BVN verified) → Tier 2 → Tier 3, by request and admin approval */
    TIER_1: 1,
    TIER_2: 2,
    TIER_3: 3,
    /** Businesses & SMEs (KYB) */
    BUSINESS: 4,
    /** Financial institutions and large companies (full KYB) */
    INSTITUTION: 5,
    /** @deprecated alias of TIER_1 */
    INDIVIDUAL: 1,
} as const;

export type UserTier = 0 | 1 | 2 | 3 | 4 | 5;

export const USER_TIERS: UserTier[] = [0, 1, 2, 3, 4, 5];

/** Account types a KYB application is for (Tier 2/3 are upgrade requests, not applications) */
export const UPGRADE_TIERS: UserTier[] = [USER_TIER.BUSINESS, USER_TIER.INSTITUTION];

/** Individual tiers an individual can request, one at a time */
export const INDIVIDUAL_TIERS: UserTier[] = [USER_TIER.TIER_1, USER_TIER.TIER_2, USER_TIER.TIER_3];

export const isIndividualTier = (tier: number) => tier >= USER_TIER.TIER_1 && tier <= USER_TIER.TIER_3;
export const isBusinessTier = (tier: number) => tier === USER_TIER.BUSINESS || tier === USER_TIER.INSTITUTION;

export const TIER_NAME: Record<UserTier, string> = {
    0: "Unverified",
    1: "Tier 1",
    2: "Tier 2",
    3: "Tier 3",
    4: "Business",
    5: "Institution",
};

/** How a tier reads in sentences: "Tier 2", "Business", "Unverified" */
export const tierLabel = (tier: number): string => TIER_NAME[tier as UserTier] ?? `Tier ${tier}`;

/** Default daily limits in NGN; Unverified accounts can't transact and Institutions are unlimited */
export const DEFAULT_TIER_DAILY_LIMIT_NGN = {
    tier1: 5_000_000,
    tier2: 10_000_000,
    tier3: 15_000_000,
    business: 150_000_000,
};

export type TierLimitKey = keyof typeof DEFAULT_TIER_DAILY_LIMIT_NGN;

/**
 * The daily limit resets at midnight Lagos time (WAT, UTC+1, no daylight saving)
 */
export const LIMIT_DAY_UTC_OFFSET_HOURS = 1;

export const isUserTier = (value: unknown): value is UserTier => USER_TIERS.includes(value as UserTier);
