import z, {ZodError} from "zod";
import {Request, Response, NextFunction} from "express";
import errorResponseMessage from "../common/messages/error-response-message";
import zodErrorHandler from "./zod.error";
import { passwordProblem } from "../common/password-policy";

const ZRegister = z.object({
    // One letter is a name too (some people's legal names are)
    firstName: z
        .string()
        .trim()
        .min(1, "First name is required")
        .max(60, "First name is too long")
        .refine((val) => val !== undefined && val !== null, {
            message: "First name is required"
        }),
    lastName: z
        .string()
        .trim()
        .min(1, "Last name is required")
        .max(60, "Last name is too long")
        .refine((val) => val !== undefined && val !== null, {
            message: "Last name is required"
        }),

    email: z
        .string()
        .email("Invalid email format")
        .refine((email) => {
            const emailRegex = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,6}$/;
            return emailRegex.test(email);
        }, "Invalid email format"),
    password: z.string({ required_error: "Choose a password" }),
    // Asked on the first page: the WhatsApp number, and the phone number (often the same).
    // Older clients sent only phoneNumber, meaning the WhatsApp number. Optional so they still work.
    whatsappNumber: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, "Enter a valid WhatsApp number").optional(),
    phoneNumber: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, "Enter a valid phone number").optional(),
    // The Terms of Service and Privacy Policy, accepted with the sign-up checkbox
    acceptedTerms: z.literal(true, { errorMap: () => ({ message: "Accept the Terms of Service and Privacy Policy to create your account" }) }),
}).superRefine((data, ctx) => {
    // Strong enough, and not built from the person's name or email
    const problem = passwordProblem(data.password, data);
    if (problem) ctx.addIssue({ code: "custom", path: ["password"], message: problem });
})

export const SIGNUP_PURPOSES = ['business', 'personal', 'travel', 'investment', 'savings', 'others'] as const;
/** What sign-up offers now; older answers (ads, referrals, events…) stay on existing users */
export const HEAR_ABOUT_US_OPTIONS = ['reddit', 'influencers', 'facebook', 'instagram', 'tiktok', 'google', 'linkedin', 'youtube', 'x-twitter', 'ai', 'trustpilot', 'whatsapp', 'friends', 'others'] as const;

/**
 * The second sign-up step. It only asks what's needed to open a Tier 1 account;
 * identity and business details (nationality, industry, volumes) are collected
 * by the KYC / KYB application when the user upgrades their tier. The older
 * fields are still accepted so earlier clients keep working.
 */
const ZPostRegister = z.object({
    // Given on the first page now; only needed here if it wasn't
    // A blank one means "keep the number from the first page" (never wipes it); same rule as the first page
    phoneNumber: z.preprocess(
        (v) => (typeof v === "string" && !v.trim() ? undefined : v),
        z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, "Enter a valid WhatsApp number").optional(),
    ),
    countryOfResidence: z.string().trim().min(2, "Country of residence is required").max(56),
    purpose: z.enum(SIGNUP_PURPOSES, {
        errorMap: () => ({message: "Please select a valid purpose"})
    }),
    hearAboutUs: z.enum(HEAR_ABOUT_US_OPTIONS, {
        errorMap: () => ({message: "Please select a valid option for how you heard about us"})
    }),
    hearAboutUsOther: z.string().trim().max(30, "Please keep this to 30 characters").optional(),
    countryOfOrigin: z.string().trim().min(2).max(56).optional(),
    typeOfBusiness: z.enum(['creators', 'retail-sales', 'software', 'services', 'entertainment', 'media', 'payments', 'others']).optional(),
    monthlyVolume: z.string().trim().max(60).optional(),
})
    .superRefine((data, ctx) => {
        if (data.hearAboutUs === "others" && !data.hearAboutUsOther) {
            ctx.addIssue({
                code: "custom",
                message: "Please tell us how you heard about us",
                path: ["hearAboutUsOther"]
            })
        }
    })

/** The validated sign-up fields only (unknown keys such as role or tier are dropped) */
export const parsePostRegistration = (body: unknown) => ZPostRegister.parse(body);

const ZUpdateUser = z.object({
    status: z.enum(['active', 'inactive', 'deactivated', 'suspended'], {
        errorMap: () => ({message: "Status can either be 'Active', 'Suspended' or 'Deactivated'"})
    }),
    role: z.enum(['ADMIN', 'USER'], {
        errorMap: () => ({message: "Role can either be 'User' or 'Administrator'"})
    })
})

const validateRegistration = (req: Request, res: Response, next: NextFunction) => {
    try {
        ZRegister.parse(req.body);
        next()
    } catch (error) {
        zodErrorHandler(error, next)
    }
}

export const validatePostRegistration = (req: Request, res: Response, next: NextFunction) => {
    try {
        ZPostRegister.parse(req.body);
        next()
    } catch (error) {
        zodErrorHandler(error, next)
    }
}

export const validateUpdateUser = (req: Request, res: Response, next: NextFunction) => {
    try {
        ZUpdateUser.parse(req.body);
        next()
    } catch (error) {
        zodErrorHandler(error, next)
    }
}

export default validateRegistration;