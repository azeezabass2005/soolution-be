import z from "zod";
import { Request, Response, NextFunction } from "express";
import zodErrorHandler from "./zod.error";
import { WALLET_LIMITS } from "../config/wallet-limits.config";
import { OGATEWAY_NETWORKS } from "../common/constant";

// Send NGN→GHS: Fincra payout to mobile money, or to a Ghana bank account (beta: checked when the send is made).
// Debits NGN wallet, so PIN required.
const ZCreateOGatewayPayout = z.object({
    amount: z.coerce.number().positive("Amount must be a positive number"),
    fromAmount: z.coerce.number().positive("fromAmount must be a positive number").optional(),
    fromCurrency: z.literal("NGN"),
    toCurrency: z.literal("GHS"),

    destination: z.discriminatedUnion("accountType", [
        z.object({
            accountType: z.literal("momo"),
            accountName: z.string().min(1, "Recipient account name is required"),
            accountNumber: z.string().min(1, "Recipient account number is required"),
            network: z.enum(OGATEWAY_NETWORKS, { errorMap: () => ({ message: "Choose the mobile money network" }) }),
        }),
        z.object({
            accountType: z.literal("bank"),
            accountName: z.string().min(1, "Recipient account name is required"),
            accountNumber: z.string().regex(/^[0-9A-Za-z]{5,24}$/, "Enter a valid account number"),
            // Fincra's bank code (or SWIFT code, or the bank's name) from the Ghana bank list
            bank: z.string().min(2, "Choose the recipient's bank"),
        }),
    ], { errorMap: () => ({ message: "Send to mobile money or a bank account" }) }),

    pin: z
        .string()
        .length(WALLET_LIMITS.PIN_LENGTH, `PIN must be exactly ${WALLET_LIMITS.PIN_LENGTH} digits`)
        .regex(/^\d+$/, "PIN must contain only digits"),
});

// Receive GHS→NGN: a Fincra checkout link the payer opens. No wallet debit, no PIN.
// The payer's details are optional; they're used to address the checkout.
const ZCreateOGatewayCollection = z.object({
    amount: z.coerce.number().positive("Amount must be a positive number"),
    fromAmount: z.coerce.number().positive("fromAmount must be a positive number").optional(),
    fromCurrency: z.literal("GHS"),
    toCurrency: z.literal("NGN"),

    sender: z.object({
        accountName: z.string().optional(),
        accountNumber: z.string().optional(),
        network: z.string().optional(),
        email: z.string().email("Sender email must be valid").optional(),
    }).optional(),
});

export const validateCreateOGatewayPayout = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        ZCreateOGatewayPayout.parse(req.body);
        next();
    } catch (error) {
        zodErrorHandler(error, next);
    }
};

export const validateCreateOGatewayCollection = async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    try {
        ZCreateOGatewayCollection.parse(req.body);
        next();
    } catch (error) {
        zodErrorHandler(error, next);
    }
};
