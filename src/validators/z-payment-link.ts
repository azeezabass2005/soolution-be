import z from "zod";
import { PAYMENT_LINK_COLLECT_FIELDS, PAYMENT_LINK_CURRENCIES, PAYMENT_LINK_DESCRIPTION_MAX, PAYMENT_LINK_REDIRECT_MAX, PAYMENT_LINK_TITLE_MAX, PAYMENT_LINK_USAGE } from "../common/payment-link.constants";

const optionalText = (max = 100) => z.string().trim().max(max).optional().transform((v) => v || undefined);
const optionalAmount = z.preprocess(
    (v) => (v === "" || v === null || v === undefined ? undefined : Number(v)),
    z.number({ invalid_type_error: "Enter a valid amount" }).positive("Enter an amount above zero").max(1_000_000_000, "That amount is too large").optional(),
);

/** A new payment link. Leaving out `amount` lets the payer choose it. */
export const ZCreatePaymentLink = z.object({
    currency: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(PAYMENT_LINK_CURRENCIES, {
        errorMap: () => ({ message: "Choose a supported currency" }),
    })),
    /** For XOF / XAF: the country the payer pays from */
    country: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() || undefined : v ?? undefined), z.string().regex(/^[A-Z]{2}$/, "Choose a country").optional()),
    amount: optionalAmount,
    title: optionalText(PAYMENT_LINK_TITLE_MAX),
    description: optionalText(PAYMENT_LINK_DESCRIPTION_MAX),
    usage: z.enum([PAYMENT_LINK_USAGE.SINGLE, PAYMENT_LINK_USAGE.REUSABLE], {
        errorMap: () => ({ message: "Choose single-use or reusable" }),
    }).default(PAYMENT_LINK_USAGE.REUSABLE),
    /** Where to send the payer after paying: a full https:// address (http:// only for localhost) */
    redirectUrl: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() || undefined : v ?? undefined),
        z.string()
            .max(PAYMENT_LINK_REDIRECT_MAX, "That address is too long")
            .refine((v) => {
                try {
                    const url = new URL(v);
                    return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
                } catch {
                    return false;
                }
            }, "Enter a full web address starting with https://")
            .optional(),
    ),
    /** Details the payer must give, besides what paying needs */
    collect: z.preprocess(
        (v) => (Array.isArray(v) ? Array.from(new Set(v)) : v ?? []),
        z.array(z.enum(PAYMENT_LINK_COLLECT_FIELDS, { errorMap: () => ({ message: "Choose name, email or phone" }) }))
            .max(PAYMENT_LINK_COLLECT_FIELDS.length),
    ),
});

export const ZUpdatePaymentLink = z.object({
    active: z.boolean({ required_error: "active is required", invalid_type_error: "active must be true or false" }),
});

/** Changes to a link's details (its currency and country stay as made). null clears a field. */
export const ZEditPaymentLink = z.object({
    amount: z.preprocess(
        (v) => (v === "" ? null : v === null || v === undefined ? v : Number(v)),
        z.number({ invalid_type_error: "Enter a valid amount" }).positive("Enter an amount above zero").max(1_000_000_000, "That amount is too large").nullable().optional(),
    ),
    title: z.string().trim().max(PAYMENT_LINK_TITLE_MAX).nullable().optional().transform((v) => (v === undefined ? undefined : v || null)),
    redirectUrl: ZCreatePaymentLink.shape.redirectUrl.nullable().transform((v) => v ?? null).optional(),
    collect: ZCreatePaymentLink.shape.collect.optional(),
}).refine((d) => Object.values(d).some((v) => v !== undefined), { message: "Nothing to change" });

/** What the payer fills in on the public link page */
export const ZPayPaymentLink = z
    .object({
        amount: optionalAmount,
        // "checkout": paid on the provider's page, which asks for the wallet (Fincra, any currency but GHS)
        method: z.enum(["momo", "bank", "checkout"], { errorMap: () => ({ message: "Choose how you'll pay" }) }),
        momoNetwork: optionalText(60),
        momoNumber: optionalText(30),
        momoName: optionalText(),
        bankName: optionalText(),
        bankCode: optionalText(40),
        accountNumber: optionalText(40),
        accountName: optionalText(),
        email: z.string().trim().email("Enter a valid email").max(120).optional().or(z.literal("").transform(() => undefined)),
        /** Asked for when the link's owner wants them */
        payerName: optionalText(),
        payerPhone: z.string().trim().max(30).optional().transform((v) => v || undefined)
            .refine((v) => v === undefined || /^\+?[0-9 ()-]{6,25}$/.test(v), "Enter a valid phone number"),
    })
    .superRefine((data, ctx) => {
        const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
        if (data.method === "checkout") return;
        if (data.method === "momo") {
            if (!data.momoNetwork) issue("momoNetwork", "Choose your provider");
            if (!data.momoNumber) issue("momoNumber", "Enter your mobile money number");
            else if (!/^\+?[0-9 ]{6,20}$/.test(data.momoNumber)) issue("momoNumber", "Enter a valid phone number");
            if (!data.momoName) issue("momoName", "Enter the name on your mobile money account");
        } else {
            if (!data.bankName) issue("bankName", "Enter your bank");
            if (!data.accountNumber) issue("accountNumber", "Enter your account number");
            else if (!/^[0-9A-Za-z -]{4,40}$/.test(data.accountNumber)) issue("accountNumber", "Enter a valid account number");
            if (!data.accountName) issue("accountName", "Enter the name on your account");
        }
    });

export type PayPaymentLinkInput = z.infer<typeof ZPayPaymentLink>;
