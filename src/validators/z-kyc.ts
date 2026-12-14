import z from "zod";
import { USER_TIER, type UserTier } from "../common/tier.constants";
import {
    BUSINESS_PURPOSES,
    BUSINESS_TYPES,
    INDUSTRIES,
    MAX_BUSINESS_PURPOSES,
    MAX_INDUSTRIES,
    ID_TYPES,
    KYC_QUESTIONS,
    KYC_STEP,
    KycStep,
    KycType,
    LEGAL_ENTITY_TYPES,
    SOURCES_OF_FUNDS,
    TRANSACTION_PURPOSES,
} from "../common/kyc.constants";

const requiredText = (label: string, max: number = 200) =>
    z.string({ required_error: `${label} is required` }).trim().min(1, `${label} is required`).max(max, `${label} is too long`);

const optionalText = (max: number = 200) => z.string().trim().max(max).optional().or(z.literal(""));

const isoDate = (label: string) =>
    z.string({ required_error: `${label} is required` })
        .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must be a valid date`)
        .refine((value) => !isNaN(new Date(value).getTime()), `${label} must be a valid date`)
        .refine((value) => new Date(value) <= new Date(), `${label} cannot be in the future`);

const adultDateOfBirth = isoDate("Date of birth").refine((value) => {
    const eighteenYearsAgo = new Date();
    eighteenYearsAgo.setFullYear(eighteenYearsAgo.getFullYear() - 18);
    return new Date(value) <= eighteenYearsAgo;
}, "Must be at least 18 years old");

const countryCode = z.string({ required_error: "Country is required" }).regex(/^[A-Z]{2}$/, "Country is required");

const email = z.string({ required_error: "Email address is required" }).trim().email("Invalid email address").max(200);

const phoneNumber = z.string({ required_error: "Phone number is required" }).trim().regex(/^\+?[0-9 ()-]{7,20}$/, "Invalid phone number");

const url = (label: string) => z.string({ required_error: `${label} is required` }).trim().url(`${label} must be a valid URL (include https://)`).max(500);

const entityId = z.string().regex(/^[a-zA-Z0-9-]{8,64}$/, "Invalid id");

/**
 * Country → state → LGA (Nigeria), then city, nearest landmark or bus stop,
 * apartment & street, and postal code.
 */
const AddressSchema = z.object({
    country: countryCode,
    state: requiredText("State/Province", 100),
    lga: optionalText(100),
    city: requiredText("City", 100),
    landmark: optionalText(200),
    street: requiredText("Apartment & street"),
    postcode: requiredText("Postal code", 20),
}).superRefine((address, ctx) => {
    if (address.country === "NG" && !address.lga?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lga"], message: "Local government area is required" });
    }
});

/** "www.example.com" → "https://www.example.com"; must have a real domain */
const website = z.preprocess(
    (v) => (typeof v === "string" && v.trim() && !/^https?:\/\//i.test(v.trim()) ? `https://${v.trim()}` : v),
    z.string().trim().max(500)
        .url("Enter a valid website, e.g. www.example.com")
        .refine((v) => { try { return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(new URL(v).hostname); } catch { return false; } }, "Enter a valid website, e.g. www.example.com"),
).optional().or(z.literal(""));

/** Nigerian formats: Tax ID 773673828-0001 (8–10 digits, a dash, 4 digits); CAC numbers RC / BN / IT / LP / LLP and digits */
export const NG_TAX_ID = /^\d{8,10}-\d{4}$/;
export const NG_REGISTRATION_NUMBER = /^(RC|BN|IT|LP|LLP)\s?-?\d{3,8}$/i;

const listOf = <T extends readonly [string, ...string[]]>(values: T, label: string, max: number) =>
    z.array(z.enum(values, { errorMap: () => ({ message: `Choose from the ${label} list` }) }), { required_error: `Choose at least one ${label}` })
        .min(1, `Choose at least one ${label}`)
        .max(max, `Choose up to ${max}`)
        .refine((list) => new Set(list).size === list.length, "Each can be chosen once");

const withOther = <T extends z.ZodRawShape>(shape: T, field: string, otherField: string, label: string) =>
    z.object(shape).superRefine((data: any, ctx) => {
        if (data[field] === "others" && !data[otherField]?.trim()) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [otherField], message: `Please specify the ${label}` });
        }
    });

/** Businesses choose industries (up to 3); institutions an institution type. Both: purposes (up to 5). */
export const businessGeneral = (tier: UserTier) => z.object({
    applicantName: requiredText("Name of the applicant"),
    applicantEmail: email,
    businessName: requiredText("Business name"),
    tradeName: optionalText(),
    registrationNumber: requiredText("Registration number", 100),
    taxNumber: requiredText("Tax ID", 100),
    ...(tier >= USER_TIER.INSTITUTION
        ? { businessType: z.enum(BUSINESS_TYPES, { errorMap: () => ({ message: "Institution type is required" }) }), businessTypeOther: optionalText() }
        : { industries: listOf(INDUSTRIES, "industry", MAX_INDUSTRIES), industryOther: optionalText() }),
    purposes: listOf(BUSINESS_PURPOSES, "purpose", MAX_BUSINESS_PURPOSES),
    purposeOther: optionalText(),
    legalEntityType: z.enum(LEGAL_ENTITY_TYPES, { errorMap: () => ({ message: "Legal entity type is required" }) }),
    website,
    address: AddressSchema,
    description: z.string({ required_error: "Description is required" }).trim()
        .min(100, "Description must be at least 100 characters")
        .max(3000, "Description is too long"),
}).superRefine((data: any, ctx) => {
    const other = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (data.businessType === "others" && !data.businessTypeOther?.trim()) other("businessTypeOther", "Please specify the institution type");
    if (data.industries?.includes("Others") && !data.industryOther?.trim()) other("industryOther", "Please specify the industry");
    if (data.purposes?.includes("Others") && !data.purposeOther?.trim()) other("purposeOther", "Please specify the purpose");
    // Nigerian businesses: the CAC and tax formats
    if (data.address?.country === "NG") {
        if (!NG_REGISTRATION_NUMBER.test(String(data.registrationNumber ?? "").trim())) other("registrationNumber", "Enter the CAC number, e.g. RC 1234567 or BN 1234567");
        if (!NG_TAX_ID.test(String(data.taxNumber ?? "").replace(/\s/g, ""))) other("taxNumber", "Enter the Tax ID like 773673828-0001");
    }
});

/** The Business (SME) form; kept for callers that don't know the tier */
export const ZBusinessGeneral = businessGeneral(USER_TIER.BUSINESS);

export const ZPersonal = withOther({
    firstName: requiredText("First name", 100),
    middleName: optionalText(100),
    lastName: requiredText("Last name", 100),
    dateOfBirth: adultDateOfBirth,
    nationality: countryCode,
    email,
    phoneNumber,
    occupation: requiredText("Occupation", 100),
    sourceOfFunds: z.enum(SOURCES_OF_FUNDS, { errorMap: () => ({ message: "Source of funds is required" }) }),
    sourceOfFundsOther: optionalText(),
    purpose: z.enum(TRANSACTION_PURPOSES, { errorMap: () => ({ message: "Purpose is required" }) }),
    idType: z.enum(ID_TYPES, { errorMap: () => ({ message: "ID type is required" }) }),
    idNumber: requiredText("ID number", 50),
    address: AddressSchema,
}, "sourceOfFunds", "sourceOfFundsOther", "source of funds");

const ownershipPercentage = z.coerce.number({ invalid_type_error: "Ownership percentage is required" })
    .gt(0, "Ownership percentage must be greater than 0")
    .max(100, "Ownership percentage cannot exceed 100");
/** A director who owns nothing is listed with 0% */
const directorShare = z.coerce.number({ invalid_type_error: "Ownership percentage is required" })
    .min(0, "Ownership percentage can't be negative")
    .max(100, "Ownership percentage cannot exceed 100");

export const ZUbo = z.discriminatedUnion("kind", [
    z.object({
        id: entityId,
        kind: z.literal("individual"),
        fullName: requiredText("Name"),
        dateOfBirth: adultDateOfBirth,
        country: countryCode,
        email,
        phoneNumber,
        ownershipPercentage: directorShare,
        isPep: z.boolean({ required_error: "Please say whether this person is a PEP" }),
        /** "This UBO is a director", or a director who isn't an owner (0%) */
        isDirector: z.boolean().optional().default(false),
        idType: z.enum(ID_TYPES, { errorMap: () => ({ message: "Choose the ID they'll upload" }) }),
    }),
    z.object({
        id: entityId,
        kind: z.literal("company"),
        companyName: requiredText("Company name"),
        registrationNumber: requiredText("Registration number", 100),
        country: countryCode,
        email,
        ownershipPercentage,
    }),
]);

export const ZDirector = z.object({
    id: entityId,
    fullName: requiredText("Full name"),
    dateOfBirth: adultDateOfBirth,
    country: countryCode,
    street: requiredText("Building/Street"),
    city: requiredText("City", 100),
    state: requiredText("State/Province", 100),
    postcode: requiredText("Postcode", 20),
    email,
    socialProfileUrl: url("Social media profile URL"),
});

const uniqueIds = (items: { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

const uboList = (min: number) => z.array(ZUbo)
    .superRefine((list, ctx) => list.forEach((ubo, i) => {
        // Only a director may own nothing
        if (!(ubo.ownershipPercentage > 0) && !(ubo.kind === "individual" && ubo.isDirector)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "ownershipPercentage"], message: "Ownership percentage must be greater than 0" });
        }
    }))
    .refine((list) => list.filter((ubo) => ubo.ownershipPercentage > 0).length >= min, "Add at least one beneficial owner")
    .refine((list) => list.length <= 30, "You can add at most 30 owners and directors")
    .refine(uniqueIds, "Duplicate beneficial owner")
    .refine((ubos) => ubos.reduce((sum, ubo) => sum + ubo.ownershipPercentage, 0) <= 100, "Total ownership cannot exceed 100%");

/** Allowed rounding gap when shares don't divide evenly (e.g. 33.33% × 3) */
const OWNERSHIP_TOLERANCE = 0.05;

const totalOwnership = (ubos: { ownershipPercentage: number }[]) =>
    Math.round(ubos.reduce((sum, ubo) => sum + ubo.ownershipPercentage, 0) * 100) / 100;

/**
 * Completing the UBOs & Directors step: every shareholder must be listed, so
 * ownership adds up to 100%. Businesses also name at least one director here
 * (institutions have their own directors step).
 */
const uboStepComplete = (tier: UserTier) => uboList(1)
    .refine(
        (ubos) => Math.abs(totalOwnership(ubos) - 100) <= OWNERSHIP_TOLERANCE,
        (ubos) => ({ message: `Ownership adds up to ${totalOwnership(ubos)}%. List every shareholder so the total is 100%.` }),
    )
    .refine(
        (ubos) => tier >= USER_TIER.INSTITUTION || ubos.some((ubo) => ubo.kind === "individual" && ubo.isDirector),
        "Add at least one director: tick \"This UBO is a director\" or add a director",
    );

const directorList = (min: number) => z.array(ZDirector)
    .min(min, "Add at least one director")
    .max(20, "You can add at most 20 directors")
    .refine(uniqueIds, "Duplicate director");

const questionnaire = (type: KycType) => z.object(
    Object.fromEntries(KYC_QUESTIONS[type].map((q) => [
        q.key,
        z.enum(["yes", "no"], { errorMap: () => ({ message: "Please answer this question" }) }),
    ]))
).extend({ additionalInfo: optionalText(2000) });

/**
 * Drafts (partially filled forms) are stored as-is so nothing typed is lost;
 * only a flat record of short primitive values is accepted.
 */
const draftValue = z.union([z.string().max(5000), z.number(), z.boolean(), z.null()]);
const ZDraftForm = z.record(z.union([draftValue, z.array(z.string().max(200)).max(20), z.record(draftValue)]))
    .refine((value) => Object.keys(value).length <= 50, "Too many fields");

/**
 * Returns the schema for a step's data.
 * `complete` = the user pressed "Save & Continue" and the step must be fully valid.
 */
export const getStepSchema = (type: KycType, step: KycStep, complete: boolean, tier: UserTier = USER_TIER.BUSINESS): z.ZodTypeAny | null => {
    switch (step) {
        case KYC_STEP.GENERAL:
            return type === "business" ? (complete ? businessGeneral(tier) : ZDraftForm) : null;
        case KYC_STEP.PERSONAL:
            return type === "individual" ? (complete ? ZPersonal : ZDraftForm) : null;
        case KYC_STEP.UBOS:
            return type === "business" ? (complete ? uboStepComplete(tier) : uboList(0)) : null;
        case KYC_STEP.DIRECTORS:
            return type === "business" ? directorList(complete ? 1 : 0) : null;
        case KYC_STEP.QUESTIONNAIRE:
            return complete ? questionnaire(type) : ZDraftForm;
        case KYC_STEP.DOCUMENTS:
            // Documents are uploaded individually; completion is checked against the uploads
            return z.any();
        default:
            return null;
    }
};

export const ZKycStart = z.object({
    type: z.enum(["individual", "business"], { errorMap: () => ({ message: "Choose individual or business" }) }),
    /** 4 Business, 5 Institution. Older clients send 2 / 3 for those, or only a type. */
    tier: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)], { errorMap: () => ({ message: "Choose Business or Institution" }) }).optional(),
}).transform((data) => {
    if (data.type === "individual") return { type: data.type, tier: USER_TIER.TIER_2 as UserTier };
    const tier = data.tier === 2 || data.tier === 4 ? USER_TIER.BUSINESS : USER_TIER.INSTITUTION;
    return { type: data.type, tier: tier as UserTier };
});

export const ZTierOverride = z.object({
    tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)], { errorMap: () => ({ message: "Choose a tier" }) }),
    reason: z.string({ required_error: "Please give a reason" }).trim().min(3, "Please give a reason").max(500),
});

export const ZKycReview = z.object({
    status: z.enum(["under_review", "approved", "rejected"], { errorMap: () => ({ message: "Invalid status" }) }),
    note: z.string().trim().max(2000).optional(),
}).superRefine((data, ctx) => {
    if (data.status === "rejected" && !data.note) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["note"], message: "Please give a reason for rejecting" });
    }
});
