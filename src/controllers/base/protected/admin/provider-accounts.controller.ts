import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import fincraService, { FincraError } from "../../../../services/fincra.service";
import spotflowService, { SpotflowError } from "../../../../services/spotflow.service";
import yellowCardService from "../../../../services/yellowcard.service";
import platformSettingsService from "../../../../services/platform-settings.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

const bad = (message: string) => errorResponseMessage.createError(400, message, ErrorSeverity.LOW);
const amountOf = (v: unknown, min = 1) => {
    const n = Number(v);
    if (!(n >= min) || n > 1_000_000_000) throw bad(`Enter an amount from ${min}`);
    return Math.round(n * 100) / 100;
};
const pageOf = (v: unknown) => Math.max(1, Math.min(500, Number(v) || 1));
const ref = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`.toUpperCase();
const nameParts = (full: string) => {
    const parts = full.trim().split(/\s+/);
    return { firstName: parts[0] || full, lastName: parts.slice(1).join(" ") || parts[0] || full };
};

/**
 * Our own accounts at Fincra, Spotflow and YellowCard, run from the admin
 * dashboard like the OGateway one (mounted at /protected/admin/providers):
 *
 *   Fincra     GET  /fincra/balances, /fincra/banks, /fincra/account-name, /fincra/history?kind=payouts|wallet|conversions
 *              GET  /fincra/convert/preview   POST /fincra/convert   POST /fincra/withdraw (naira to a bank)
 *   Spotflow   GET  /spotflow/balances, /spotflow/banks?currency, /spotflow/account-name, /spotflow/history
 *              POST /spotflow/withdraw (to a bank)
 *   YellowCard GET  /yellowcard/balances, /yellowcard/history?kind=payments|collections, /yellowcard/addresses
 *              PUT  /yellowcard/addresses (the top-up addresses from YellowCard's Treasury Portal)
 *
 * This is the company's own money, not customers': nothing here touches the
 * books. Anything that moves money needs `confirm: true`. Every request is in
 * the admin activity log.
 */
class AdminProviderAccountsController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.can("profit_balances"));

        // ─── Fincra ───
        this.router.get("/fincra/balances", this.handle(async () => ({ balances: await fincraService.getBalances() })));
        this.router.get("/fincra/banks", this.handle(async () => ({ banks: await fincraService.listBanks("NG", "NGN", "bank_account") })));
        this.router.get("/fincra/account-name", this.handle(async (req) => {
            const bank = String(req.query.bank ?? "");
            const accountNumber = String(req.query.accountNumber ?? "").replace(/\D/g, "");
            if (!bank || accountNumber.length !== 10) throw bad("Choose the bank and enter the 10-digit account number");
            return { accountName: (await fincraService.resolveAccount({ currency: "NGN", accountNumber, bankCode: bank })).accountName };
        }));
        this.router.get("/fincra/history", this.handle(async (req) => {
            const kind = ["payouts", "wallet", "conversions"].includes(String(req.query.kind)) ? String(req.query.kind) as "payouts" | "wallet" | "conversions" : "wallet";
            const action = req.query.action === "debit" ? "debit" : "credit";
            return fincraService.history(kind, { page: pageOf(req.query.page), action });
        }));
        const FINCRA_WALLETS = ["NGN", "GHS", "KES", "XOF", "XAF", "UGX", "TZS", "ZMW", "USD"];
        const fincraCurrency = (v: unknown) => {
            const c = String(v ?? "").toUpperCase();
            if (!FINCRA_WALLETS.includes(c)) throw bad(`Choose one of ${FINCRA_WALLETS.join(", ")}`);
            return c;
        };
        this.router.get("/fincra/convert/preview", this.handle(async (req) => {
            const source = fincraCurrency(req.query.source);
            const destination = fincraCurrency(req.query.destination);
            if (source === destination) throw bad("Pick two different currencies");
            const quote = await fincraService.quote({ sourceCurrency: source, destinationCurrency: destination, amount: amountOf(req.query.amount), action: "send", transactionType: "conversion", paymentDestination: "fliqpay_wallet" } as any);
            return { rate: Number(quote?.rate) || 0, convertedAmount: Number(quote?.destinationAmount ?? quote?.amountToReceive) || 0 };
        }));
        this.router.post("/fincra/convert", this.handle(async (req) => {
            const source = fincraCurrency(req.body?.source);
            const destination = fincraCurrency(req.body?.destination);
            if (source === destination) throw bad("Pick two different currencies");
            if (req.body?.confirm !== true) throw bad("Confirm the conversion");
            const amount = amountOf(req.body?.amount);
            const conversion = await fincraService.convert({ sourceCurrency: source, destinationCurrency: destination, amount, customerReference: ref("FCADM-CNV") });
            this.logger.warn("Fincra: wallets converted by an admin", { source, destination, amount, reference: conversion?.reference });
            return { conversion };
        }));
        this.router.post("/fincra/withdraw", this.handle(async (req) => {
            const amount = amountOf(req.body?.amount, 100);
            const bank = String(req.body?.bank ?? "").trim();
            const accountNumber = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
            const accountName = String(req.body?.accountName ?? "").trim();
            if (!bank) throw bad("Choose the bank");
            if (accountNumber.length !== 10) throw bad("Enter the 10-digit account number");
            if (accountName.length < 3) throw bad("Enter the name on the account");
            if (req.body?.confirm !== true) throw bad("Confirm the withdrawal");
            const payout = await fincraService.createPayout({
                customerReference: ref("FCADM-WD"),
                sourceCurrency: "NGN",
                destinationCurrency: "NGN",
                amount,
                paymentDestination: "bank_account",
                description: "Withdrawal from our Fincra account",
                beneficiary: { ...nameParts(accountName), accountHolderName: accountName, accountNumber, bankCode: bank, country: "NG" },
            });
            this.logger.warn("Fincra: naira withdrawn by an admin", { amount, bank, accountNumber: `••••${accountNumber.slice(-4)}`, reference: payout?.customerReference });
            return { payout };
        }));

        // ─── Spotflow ───
        const spotflowCurrency = (v: unknown) => {
            const c = String(v ?? "NGN").toUpperCase();
            if (c !== "NGN" && c !== "GHS") throw bad("Choose NGN or GHS");
            return c as "NGN" | "GHS";
        };
        this.router.get("/spotflow/balances", this.handle(async () => ({ balances: await spotflowService.mainBalances() })));
        this.router.get("/spotflow/banks", this.handle(async (req) => ({ banks: await spotflowService.transferBanks(spotflowCurrency(req.query.currency)) })));
        this.router.get("/spotflow/account-name", this.handle(async (req) => {
            const currency = spotflowCurrency(req.query.currency);
            const bank = String(req.query.bank ?? "");
            const accountNumber = String(req.query.accountNumber ?? "").replace(/\D/g, "");
            if (!bank || accountNumber.length < 6) throw bad("Choose the bank and enter the account number");
            return spotflowService.resolveTransferAccount(currency, bank, accountNumber);
        }));
        this.router.get("/spotflow/history", this.handle(async (req) => spotflowService.listPayments(pageOf(req.query.page) - 1, 20)));
        this.router.post("/spotflow/withdraw", this.handle(async (req) => {
            const currency = spotflowCurrency(req.body?.currency);
            const amount = amountOf(req.body?.amount, currency === "NGN" ? 100 : 1);
            const bank = String(req.body?.bank ?? "").trim();
            const accountNumber = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
            const accountName = String(req.body?.accountName ?? "").trim();
            if (!bank) throw bad("Choose the bank");
            if (accountNumber.length < 6) throw bad("Enter the account number");
            if (accountName.length < 3) throw bad("Enter the name on the account");
            if (req.body?.confirm !== true) throw bad("Confirm the withdrawal");
            const transfer = await spotflowService.transfer({ reference: crypto.randomUUID(), currency, amount, bankCode: bank, accountNumber, accountName, narration: "Withdrawal" });
            this.logger.warn("Spotflow: balance withdrawn by an admin", { currency, amount, bank, accountNumber: `••••${accountNumber.slice(-4)}`, reference: transfer?.reference });
            return { transfer };
        }));

        // ─── YellowCard ───
        this.router.get("/yellowcard/balances", this.handle(async () => {
            const account: any = await yellowCardService.getAccount();
            const list: any[] = Array.isArray(account?.accounts) ? account.accounts : Array.isArray(account) ? account : [];
            const balances = list.length
                ? list.map((a) => ({ currency: String(a.currency ?? "").toUpperCase(), available: Number(a.available ?? a.balance) || 0 }))
                : [{ currency: "USD", available: Number(account?.available ?? account?.balance) || 0 }];
            return { balances };
        }));
        this.router.get("/yellowcard/history", this.handle(async (req) => {
            const kind = req.query.kind === "collections" ? "collections" : "payments";
            return yellowCardService.history(kind, { page: pageOf(req.query.page) });
        }));
        this.router.get("/yellowcard/addresses", this.handle(async () => ({ addresses: (await platformSettingsService.getOperations()).treasury.topUpAddresses })));
        this.router.put("/yellowcard/addresses", this.handle(async (req, res) => {
            const updated = await platformSettingsService.updateSettings({ operations: { treasury: { topUpAddresses: req.body?.addresses } } } as any, res.locals.user?.id);
            return { addresses: (updated as any)?.operations?.treasury?.topUpAddresses ?? (await platformSettingsService.getOperations()).treasury.topUpAddresses };
        }));
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res));
            } catch (error: any) {
                if (error instanceof FincraError || error instanceof SpotflowError) {
                    const status = Number(error.status);
                    return next(errorResponseMessage.createError(status >= 400 && status < 500 ? 400 : 503, error.message, ErrorSeverity.LOW));
                }
                const ycMessage = error?.response?.data?.message;
                if (ycMessage) return next(errorResponseMessage.createError(503, String(ycMessage), ErrorSeverity.LOW));
                next(error);
            }
        };
    }
}

export default new AdminProviderAccountsController().router;
