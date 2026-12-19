import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import BaseController from "../../base-controller";
import RoleMiddleware, { accessOf } from "../../../../middlewares/role.middleware";
import treasuryMovesService, { type SavedTarget } from "../../../../services/treasury-moves.service";
import { applySavedDestination } from "../../../../services/treasury-destinations.service";
import fincraService, { FincraError } from "../../../../services/fincra.service";
import spotflowService, { SpotflowError } from "../../../../services/spotflow.service";
import yellowCardService from "../../../../services/yellowcard.service";
import config from "../../../../config/env.config";
import ghanaAccountService from "../../../../services/ghana-account.service";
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
        // The dashboard's summary: our main balances, for roles the super admin chooses
        this.router.get("/summary", RoleMiddleware.can("dashboard.provider_balances", "profit_balances", "treasury.moves"), this.handle(async () => {
            // One reading a minute: the GHS total asks Spotflow for every account's balance
            if (this.summaryCache && Date.now() - this.summaryCache.at < 60_000) return this.summaryCache.value;
            const value = await this.readSummary();
            this.summaryCache = { at: Date.now(), value };
            return value;
        }));
        // Reading: Liquidity Flow (and Positions & Revenue). Moving money: "Move money" only.
        this.router.use(RoleMiddleware.can("treasury.moves", "profit_balances"));
        this.router.post(/.*/, RoleMiddleware.can("treasury.move_money"));
        this.router.put(/.*/, RoleMiddleware.can("treasury.move_money"));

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
        this.router.post("/fincra/convert", this.handle(async (req, res) => {
            const source = fincraCurrency(req.body?.source);
            const destination = fincraCurrency(req.body?.destination);
            if (source === destination) throw bad("Pick two different currencies");
            if (req.body?.confirm !== true) throw bad("Confirm the conversion");
            const amount = amountOf(req.body?.amount);
            const conversion = await fincraService.convert({ sourceCurrency: source, destinationCurrency: destination, amount, customerReference: ref("FCADM-CNV") });
            this.logger.warn("Fincra: wallets converted by an admin", { source, destination, amount, reference: conversion?.reference });
            await treasuryMovesService.recordTransfer({
                provider: "fincra", kind: "convert", amount, currency: source, toCurrency: destination,
                toAmount: Number((conversion as any)?.destinationAmount ?? (conversion as any)?.convertedAmount) || undefined,
                providerReference: (conversion as any)?.reference, status: (conversion as any)?.status, by: res.locals.user?.id,
            });
            return { conversion };
        }));
        this.router.post("/fincra/withdraw", this.handle(async (req, res) => {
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
            await treasuryMovesService.recordTransfer({
                provider: "fincra", kind: "withdraw", amount, currency: "NGN", destination: `${accountName} ••••${accountNumber.slice(-4)}`,
                providerReference: payout?.customerReference ?? payout?.reference, status: payout?.status, by: res.locals.user?.id,
            });
            return { payout };
        }));

        // ─── Spotflow ───
        const spotflowCurrency = (v: unknown) => {
            const c = String(v ?? "NGN").toUpperCase();
            if (c !== "NGN" && c !== "GHS" && c !== "KES") throw bad("Choose NGN, GHS or KES");
            return c as "NGN" | "GHS" | "KES";
        };
        /** Where Spotflow pays out in a currency (KES: its mobile money operators), from its own list */
        const spotflowPayees = (currency: "NGN" | "GHS" | "KES") => spotflowService.transferBanks(currency);
        /** A Kenyan mobile money number as Spotflow takes it (2547…); other currencies' account numbers as typed */
        const spotflowAccountNumber = (currency: string, raw: unknown) => {
            const digits = String(raw ?? "").replace(/\D/g, "");
            if (currency !== "KES") return digits;
            const local = digits.replace(/^254/, "").replace(/^0/, "");
            if (!/^[17]\d{8}$/.test(local)) throw bad("Enter a valid Kenyan mobile money number");
            return `254${local}`;
        };
        this.router.get("/spotflow/balances", this.handle(async () => ({ balances: await spotflowService.mainBalances() })));
        this.router.get("/spotflow/banks", this.handle(async (req) => ({ banks: await spotflowPayees(spotflowCurrency(req.query.currency)) })));
        this.router.get("/spotflow/account-name", this.handle(async (req) => {
            const currency = spotflowCurrency(req.query.currency);
            if (currency === "KES") throw bad("Names can't be looked up for mobile money; type the name");
            const bank = String(req.query.bank ?? "");
            const accountNumber = String(req.query.accountNumber ?? "").replace(/\D/g, "");
            if (!bank || accountNumber.length < 6) throw bad("Choose the bank and enter the account number");
            return spotflowService.resolveTransferAccount(currency, bank, accountNumber);
        }));
        // Customers' Ghana account numbers: each one's own balance, and the total
        this.router.get("/spotflow/sub-accounts", this.handle(async () => this.subAccounts()));
        // Withdraw the ticked Ghana accounts' balances straight to one of our GHS bank or mobile money accounts:
        // one transfer per account, from its own balance (Spotflow's source.accountId)
        this.router.post("/spotflow/sub-accounts/withdraw", this.handle(async (req, res) => {
            const ids: string[] = Array.isArray(req.body?.accounts) ? [...new Set<string>(req.body.accounts.map(String))].slice(0, 100) : [];
            if (!ids.length) throw bad("Tick the accounts to withdraw from");
            const bank = String(req.body?.bank ?? "").trim();
            const accountNumber = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
            const accountName = String(req.body?.accountName ?? "").trim();
            if (!bank) throw bad("Choose the bank or mobile money network");
            if (accountNumber.length < 6) throw bad("Enter the account or mobile money number");
            if (accountName.length < 3) throw bad("Enter the name on the account");
            if (req.body?.confirm !== true) throw bad("Confirm the withdrawal");
            const results: Array<{ id: string; accountNumber?: string; amount: number; status: "sent" | "skipped" | "failed"; note?: string; reference?: string }> = [];
            for (const id of ids) {
                const account = await ghanaAccountService.byId(id);
                if (!account) { results.push({ id, amount: 0, status: "skipped", note: "Not one of our Ghana accounts" }); continue; }
                try {
                    const balance: any = await spotflowService.accountBalance(account.providerAccountId);
                    // Whole cedis only (Spotflow takes whole amounts); what's left stays in the account
                    const amount = Math.floor(Number(balance?.availableBalance ?? balance?.balance ?? 0));
                    if (!(amount >= 1)) { results.push({ id, accountNumber: account.accountNumber, amount: 0, status: "skipped", note: "Nothing to withdraw" }); continue; }
                    const reference = crypto.randomUUID();
                    const transfer: any = await spotflowService.transfer({ reference, currency: "GHS", amount, bankCode: bank, accountNumber, accountName, narration: "Withdrawal", sourceAccountId: account.providerAccountId });
                    await treasuryMovesService.recordTransfer({
                        provider: "spotflow", kind: "withdraw", amount, currency: "GHS",
                        destination: `${accountName} ••••${accountNumber.slice(-4)} (from Ghana account ${account.accountNumber})`,
                        providerReference: transfer?.reference ?? reference, status: transfer?.status, by: res.locals.user?.id,
                    });
                    results.push({ id, accountNumber: account.accountNumber, amount, status: "sent", reference: transfer?.reference ?? reference });
                } catch (error: any) {
                    results.push({ id, accountNumber: account.accountNumber, amount: 0, status: "failed", note: String(error?.message ?? "Spotflow refused it").slice(0, 200) });
                }
            }
            this.logger.warn("Spotflow: Ghana account balances withdrawn by an admin", {
                by: res.locals.user?.id, to: `••••${accountNumber.slice(-4)}`, bank,
                sent: results.filter((r) => r.status === "sent").length, failed: results.filter((r) => r.status === "failed").length,
            });
            const sent = results.filter((r) => r.status === "sent");
            return { results, sentCount: sent.length, sentTotal: sent.reduce((t, r) => t + r.amount, 0) };
        }));
        this.router.get("/spotflow/history", this.handle(async (req) => spotflowService.listPayments(pageOf(req.query.page) - 1, 20)));
        this.router.post("/spotflow/withdraw", this.handle(async (req, res) => {
            const currency = spotflowCurrency(req.body?.currency);
            const amount = amountOf(req.body?.amount, currency === "NGN" ? 100 : 1);
            if (currency === "KES" && !Number.isInteger(amount)) throw bad("KES withdrawals are in whole shillings");
            const bank = String(req.body?.bank ?? "").trim();
            const accountNumber = spotflowAccountNumber(currency, req.body?.accountNumber);
            const accountName = String(req.body?.accountName ?? "").trim();
            if (!bank) throw bad(currency === "KES" ? "Choose M-Pesa or Airtel" : "Choose the bank");
            if (accountNumber.length < 6) throw bad("Enter the account number");
            if (accountName.length < 3) throw bad("Enter the name on the account");
            if (req.body?.confirm !== true) throw bad("Confirm the withdrawal");
            const transfer = await spotflowService.transfer({ reference: crypto.randomUUID(), currency, amount, bankCode: bank, accountNumber, accountName, narration: "Withdrawal" });
            this.logger.warn("Spotflow: balance withdrawn by an admin", { currency, amount, bank, accountNumber: `••••${accountNumber.slice(-4)}`, reference: transfer?.reference });
            await treasuryMovesService.recordTransfer({
                provider: "spotflow", kind: "withdraw", amount, currency, destination: `${accountName} ••••${accountNumber.slice(-4)}`,
                providerReference: (transfer as any)?.reference, status: (transfer as any)?.status, by: res.locals.user?.id,
            });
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
        this.router.get("/yellowcard/addresses", this.handle(async () => {
            const t = (await platformSettingsService.getOperations()).treasury;
            return { addresses: t.topUpAddresses, withdrawAddresses: t.withdrawAddresses ?? [], registrationNumber: t.registrationNumber ?? "" };
        }));
        // The whitelisted wallets (YellowCard has no API listing them) and our registration number
        // Saved destinations: a super admin's change applies now; anyone else's waits for one
        this.router.put("/yellowcard/withdraw-addresses", this.handle(async (req, res) => {
            const value = { addresses: req.body?.addresses, ...(req.body?.registrationNumber !== undefined ? { registrationNumber: req.body.registrationNumber } : {}) };
            const saved = await this.saveDestination(res, "yc_withdraw_addresses", value, req.body?.reason);
            return { withdrawAddresses: saved.withdrawAddresses, registrationNumber: saved.registrationNumber, ...(saved.request ? { request: saved.request } : {}) };
        }));
        // Withdraw our USD balance as USDT/USDC to one of the whitelisted wallets
        this.router.post("/yellowcard/withdraw", this.handle(async (req, res) => {
            const t = (await platformSettingsService.getOperations()).treasury;
            const address = String(req.body?.address ?? "").trim();
            const to = (t.withdrawAddresses ?? []).find((a) => a.address === address);
            if (!to) throw bad("Choose one of the whitelisted wallets");
            if (!t.registrationNumber) throw bad("Save the company registration number first (YellowCard asks for it)");
            const amount = amountOf(req.body?.amount, 1);
            if (req.body?.confirm !== true) throw bad("Confirm the withdrawal");
            const sequenceId = ref("YCADM-WD");
            const send = await yellowCardService.sendCrypto({ amount, coin: to.coin, network: to.network, address: to.address, sequenceId, companyName: config.COMPANY_LEGAL_NAME, registrationNumber: t.registrationNumber });
            this.logger.warn("YellowCard: USD balance withdrawn by an admin", { amount, coin: to.coin, network: to.network, address: `…${to.address.slice(-6)}`, sequenceId, admin: res.locals.user?.id, id: (send as any)?.id, status: (send as any)?.status });
            await treasuryMovesService.recordTransfer({
                provider: "yellowcard", kind: "crypto_send", amount, currency: "USD", toCurrency: to.coin,
                destination: `${to.coin} on ${to.network} …${to.address.slice(-6)}`, providerReference: (send as any)?.id ?? sequenceId, status: (send as any)?.status, by: res.locals.user?.id,
            });
            return { send };
        }));
        this.router.get("/yellowcard/withdraw/:id", this.handle(async (req) => ({ send: await yellowCardService.getCryptoSend(String(req.params.id)) })));
        this.router.put("/yellowcard/addresses", this.handle(async (req, res) => {
            const saved = await this.saveDestination(res, "yc_topup_addresses", { addresses: req.body?.addresses }, req.body?.reason);
            return { addresses: saved.addresses, ...(saved.request ? { request: saved.request } : {}) };
        }));
    }

    /** A super admin's change applies now; anyone else's is checked by the same rules later, when approved */
    private async saveDestination(res: Response, target: SavedTarget, value: unknown, reason: unknown) {
        const access = await accessOf(res);
        const by = res.locals.user.id as string;
        if (access.superAdmin) return { ...(await applySavedDestination(target, value, by)), request: null };
        const request = await treasuryMovesService.requestSavedDestination(target, value, String(reason ?? "").trim() || "Change saved destinations", { id: by, superAdmin: false });
        const t = (await platformSettingsService.getOperations()).treasury;
        return { payoutBank: t.payoutBank ?? null, withdrawAddresses: t.withdrawAddresses ?? [], registrationNumber: t.registrationNumber ?? "", addresses: t.topUpAddresses, request };
    }

    /** Each customer Ghana account's own balance at Spotflow, and the total */
    private async subAccounts() {
        // Each with our own id, so accounts can be ticked to withdraw from
        const rows = await ghanaAccountService.balances(500);
        const sum = (k: "balance" | "available") => Math.round(rows.reduce((t, r) => t + (r[k] ?? 0), 0) * 100) / 100;
        return { currency: "GHS", total: sum("balance"), available: sum("available"), unreadable: rows.filter((r) => r.balance === null).length, accounts: rows.sort((x, y) => (y.balance ?? 0) - (x.balance ?? 0)) };
    }

    private async subAccountsTotal(): Promise<number> {
        return (await this.subAccounts()).total;
    }

    private summaryCache: { at: number; value: unknown } | null = null;

    private async readSummary() {
        const settle = async <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
        const [fincra, yc, spotflow] = await Promise.all([
            settle(fincraService.getBalances()),
            settle(yellowCardService.getAccount()),
            settle(this.subAccountsTotal()),
        ]);
        const ycList: any[] = Array.isArray((yc as any)?.accounts) ? (yc as any).accounts : [];
        const ycUsd = ycList.find((a) => String(a.currency).toUpperCase() === "USD");
        // Neutral keys: staff responses drop anything named after a provider
        return {
            ngn: fincra ? Number((fincra as any[]).find((b) => b.currency === "NGN")?.available ?? 0) : null,
            usd: yc ? Number(ycUsd?.available ?? (yc as any)?.available ?? 0) : null,
            ghs: spotflow,
        };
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
