import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import treasuryMovesService from "../../../../services/treasury-moves.service";
import ogatewayService, { OGatewayError } from "../../../../services/ogateway.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";
import config from "../../../../config/env.config";

const bad = (message: string) => errorResponseMessage.createError(400, message, ErrorSeverity.LOW);

/**
 * Running our OGateway wallets from here while its dashboard is down
 * (super admins, mounted at /protected/admin/ogateway):
 *   GET  /balances                     what each wallet holds
 *   POST /fund { amount }              a temporary account to send naira to (fills the NGN wallet)
 *   GET  /banks                        banks it can pay naira to
 *   POST /withdraw                     naira from the NGN wallet to a bank account
 *   GET  /convert/preview              what a conversion would give (nothing moves)
 *   POST /convert                      convert between wallets (KES → NGN…), not reversible
 *   POST /momo/payout                  GHS / KES from our wallet to a mobile money number
 *   POST /momo/collect                 ask a mobile money number to pay GHS / KES into our wallet
 *   POST /payment-link                 OGateway's hosted page to pay us an amount
 *   GET  /payments                     payments on our OGateway account (one currency or all, last 90 days by default)
 *   GET  /account-name                 the name on a Nigerian bank account (before a naira withdrawal)
 * These move the company's own money at OGateway, not users': they aren't
 * customer transactions, and the books (ledger) aren't changed by them.
 * Every request here is kept in the admin activity log.
 */
class AdminOGatewayController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        // Reading: Liquidity Flow (and Positions & Revenue). Moving money: "Move money" only.
        this.router.use(RoleMiddleware.can("treasury.moves", "profit_balances"));
        this.router.post(/.*/, RoleMiddleware.can("treasury.move_money"));
        this.router.use((_req: Request, _res: Response, next: NextFunction) =>
            config.OGATEWAY_API_KEY ? next() : next(errorResponseMessage.createError(503, "OGateway's API key isn't set on the server", ErrorSeverity.LOW)));
        this.router.get("/balances", this.handle(async () => ({ balances: await ogatewayService.getBalances() })));
        this.router.post("/fund", this.handle(async (req) => {
            const amount = Number(req.body?.amount);
            if (!(amount >= 100) || amount > 100_000_000) throw bad("Enter an amount from ₦100");
            const phone = String(config.SUPPORT_PHONE || "").replace(/\D/g, "");
            const account = await ogatewayService.createFundingAccount({
                amount,
                reference: `OGF-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
                email: config.SUPPORT_EMAIL,
                firstName: "Soolution",
                lastName: "Technologies",
                phone: phone.length >= 10 && phone.length <= 15 ? phone : "2348160030330",
            });
            return { account, amount, note: "Transfer exactly this amount within 25 minutes; the account closes after one transfer." };
        }));
        this.router.get("/banks", this.handle(async () => ({ banks: await ogatewayService.payoutBanks("NGN") })));
        this.router.post("/withdraw", this.handle(async (req, res) => {
            const amount = Number(req.body?.amount);
            const bank = String(req.body?.bank ?? "").trim();
            const accountNumber = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
            const accountName = String(req.body?.accountName ?? "").trim();
            if (!(amount >= 100)) throw bad("Enter an amount from ₦100");
            if (!bank) throw bad("Choose the bank");
            if (accountNumber.length !== 10) throw bad("Enter the 10-digit account number");
            if (accountName.length < 3) throw bad("Enter the name on the account");
            const payment = await ogatewayService.payoutBank({
                reference: `OGW-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
                senderName: config.COMPANY_LEGAL_NAME || "Soolution Technologies Ltd.",
                amount,
                currency: "NGN",
                bank,
                accountName,
                accountNumber,
            });
            await treasuryMovesService.recordTransfer({
                provider: "ogateway", kind: "withdraw", amount, currency: "NGN", destination: `${accountName} ••••${accountNumber.slice(-4)}`,
                providerReference: (payment as any).reference_business ?? String(payment.id ?? ""), status: payment.status, by: res.locals.user?.id,
            });
            return { payment: { id: payment.id, status: payment.status, amount: payment.amount, fee: payment.fee, reference: (payment as any).reference_business } };
        }));

        const WALLETS = ["NGN", "GHS", "KES", "USD", "USDT"];
        const ref = (prefix: string) => `OGADM-${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`.toUpperCase();
        const currencyOf = (v: unknown, allowed: string[]) => {
            const c = String(v ?? "").toUpperCase();
            if (!allowed.includes(c)) throw bad(`Choose one of ${allowed.join(", ")}`);
            return c;
        };
        const amountOf = (v: unknown) => {
            const n = Number(v);
            if (!(n > 0) || n > 1_000_000_000) throw bad("Enter an amount");
            return Math.round(n * 100) / 100;
        };

        this.router.get("/convert/preview", this.handle(async (req) => {
            const source = currencyOf(req.query.source, WALLETS);
            const destination = currencyOf(req.query.destination, WALLETS);
            if (source === destination) throw bad("Pick two different currencies");
            return ogatewayService.previewConversion(source, destination, amountOf(req.query.amount));
        }));
        this.router.post("/convert", this.handle(async (req, res) => {
            const source = currencyOf(req.body?.source, WALLETS);
            const destination = currencyOf(req.body?.destination, WALLETS);
            if (source === destination) throw bad("Pick two different currencies");
            if (req.body?.confirm !== true) throw bad("Confirm the conversion");
            const amount = amountOf(req.body?.amount);
            const result = await ogatewayService.convert({ source, destination, amount });
            this.logger.warn("OGateway: wallets converted by an admin", { source, destination, amount, rate: result?.rate, convertedAmount: result?.convertedAmount });
            await treasuryMovesService.recordTransfer({ provider: "ogateway", kind: "convert", amount, currency: source, toCurrency: destination, toAmount: Number(result?.convertedAmount) || undefined, status: "completed", by: res.locals.user?.id });
            return { conversion: result };
        }));
        this.router.post("/momo/payout", this.handle(async (req, res) => {
            const currency = currencyOf(req.body?.currency, ["GHS", "KES"]);
            const accountName = String(req.body?.accountName ?? "").trim();
            if (accountName.length < 3) throw bad("Enter the name on the wallet");
            if (req.body?.confirm !== true) throw bad("Confirm the payout");
            const payment = await ogatewayService.payoutMobileMoney({
                reference: ref("PAY"),
                amount: amountOf(req.body?.amount),
                currency,
                network: ogatewayService.networkCode(currency, String(req.body?.network ?? "")),
                accountName,
                accountNumber: this.intl(currency, req.body?.accountNumber),
                reason: "Solution Pay transfer",
            });
            const number = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
            await treasuryMovesService.recordTransfer({
                provider: "ogateway", kind: "momo", amount: amountOf(req.body?.amount), currency, destination: `${accountName} ••••${number.slice(-4)}`,
                providerReference: (payment as any)?.reference_business ?? String((payment as any)?.id ?? ""), status: (payment as any)?.status, by: res.locals.user?.id,
            });
            return { payment };
        }));
        this.router.post("/momo/collect", this.handle(async (req) => {
            const currency = currencyOf(req.body?.currency, ["GHS", "KES"]);
            const accountName = String(req.body?.accountName ?? "").trim() || "Customer";
            const payment = await ogatewayService.collectMobileMoney({
                reference: ref("COL"),
                amount: amountOf(req.body?.amount),
                currency,
                network: ogatewayService.networkCode(currency, String(req.body?.network ?? "")),
                accountName,
                accountNumber: this.intl(currency, req.body?.accountNumber),
                reason: String(req.body?.reason ?? "").trim().slice(0, 100) || "Payment to Solution Pay",
            });
            return { payment };
        }));
        this.router.post("/payment-link", this.handle(async (req) => {
            const currency = currencyOf(req.body?.currency, ["GHS", "KES", "NGN"]);
            const link = await ogatewayService.createCheckout({ amount: amountOf(req.body?.amount), currency });
            if (!link?.checkout_url) throw errorResponseMessage.createError(503, "OGateway didn't return a payment page", ErrorSeverity.LOW);
            return { link };
        }));
        this.router.get("/payments", this.handle(async (req) => {
            const currencies = String(req.query.currency ?? "ALL").toUpperCase() === "ALL" ? ["NGN", "KES", "GHS"] : [currencyOf(req.query.currency, ["GHS", "KES", "NGN"])];
            const status = String(req.query.status ?? "").toUpperCase();
            const type = String(req.query.type ?? "").toUpperCase();
            const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
            const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
            // The last 90 days unless dates are picked (OGateway's list otherwise only goes back a short way)
            const to = day(req.query.to) ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
            const from = day(req.query.from) ?? new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
            const limit = 25;
            const results = await Promise.allSettled(currencies.map((currency) => ogatewayService.listPayments({
                currency,
                status: ["INITIATED", "PROCESSING", "COMPLETED", "FAILED", "CANCELLED"].includes(status) ? status : undefined,
                type: ["DEBIT", "CREDIT", "SETTLEMENT"].includes(type) ? type : undefined,
                from, to,
                offset: (page - 1) * limit,
                limit,
            })));
            const listOf = (result: any): any[] => {
                const body = result?.data ?? result?.payments ?? result;
                return Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
            };
            const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
            if (failed.length === results.length) throw failed[0].reason;
            const rows = results
                .flatMap((r) => (r.status === "fulfilled" ? listOf(r.value) : []))
                .map((p: any) => ({
                    id: p.id, amount: p.amount, fee: p.fee, currency: p.currency, status: p.status, type: p.type, channel: p.channel,
                    network: p.network, reference: p.reference_business ?? p.reference, name: p.customer?.accountName, account: p.customer?.accountNumber,
                    message: p.provider_message || p.message, createdAt: p.created_at ?? p.createdAt,
                }))
                .sort((a: any, b: any) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
            const meta = results.length === 1 && results[0].status === "fulfilled" ? (results[0].value as any)?.meta ?? null : null;
            return {
                payments: rows, meta, page, from, to,
                // A currency OGateway wouldn't list (the others still show)
                problems: failed.map((f) => String((f.reason as any)?.message ?? f.reason)).slice(0, 3),
            };
        }));
        // The name on a Nigerian bank account (OGateway's account query), before paying naira out
        this.router.get("/account-name", this.handle(async (req) => {
            const bank = String(req.query.bank ?? "").trim();
            const accountNumber = String(req.query.accountNumber ?? "").replace(/\D/g, "");
            if (!bank || accountNumber.length !== 10) throw bad("Choose the bank and enter the 10-digit account number");
            try {
                const found = await ogatewayService.accountName({ currency: "NGN", accountCode: bank, accountNumber });
                const accountName = String(found?.accountName ?? "").replace(/\s+/g, " ").trim();
                if (!accountName) throw bad("No account found with that number at this bank");
                return { accountName };
            } catch (error: any) {
                if (error?.response_code || error?.statusCode) throw error;
                throw bad(error instanceof OGatewayError && error.status && error.status < 500 ? "No account found with that number at this bank" : "We couldn't check the account right now. Try again.");
            }
        }));
    }

    /** "254712345678" from 0712…, +254 712… or 254712… */
    private intl(currency: string, raw: unknown): string {
        const dial = currency === "KES" ? "254" : "233";
        const digits = String(raw ?? "").replace(/\D/g, "");
        const number = digits.startsWith(dial) ? digits : `${dial}${digits.replace(/^0+/, "")}`;
        if (number.length < 11 || number.length > 13) throw bad("Enter the mobile money number");
        return number;
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res));
            } catch (error: any) {
                if (error instanceof OGatewayError) {
                    return next(errorResponseMessage.createError(error.status && error.status >= 400 && error.status < 500 ? 400 : 503, error.message, ErrorSeverity.LOW));
                }
                next(error);
            }
        };
    }
}

export default new AdminOGatewayController().router;
