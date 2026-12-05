import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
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
 *   GET  /payments                     payments on our OGateway account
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
        this.router.use(RoleMiddleware.can("profit_balances"));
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
        this.router.post("/withdraw", this.handle(async (req) => {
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
        this.router.post("/convert", this.handle(async (req) => {
            const source = currencyOf(req.body?.source, WALLETS);
            const destination = currencyOf(req.body?.destination, WALLETS);
            if (source === destination) throw bad("Pick two different currencies");
            if (req.body?.confirm !== true) throw bad("Confirm the conversion");
            const amount = amountOf(req.body?.amount);
            const result = await ogatewayService.convert({ source, destination, amount });
            this.logger.warn("OGateway: wallets converted by an admin", { source, destination, amount, rate: result?.rate, convertedAmount: result?.convertedAmount });
            return { conversion: result };
        }));
        this.router.post("/momo/payout", this.handle(async (req) => {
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
            const currency = currencyOf(req.query.currency ?? "GHS", ["GHS", "KES", "NGN"]);
            const status = String(req.query.status ?? "").toUpperCase();
            const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
            const limit = 25;
            const result = await ogatewayService.listPayments({ currency, status: ["INITIATED", "PROCESSING", "COMPLETED", "FAILED", "CANCELLED"].includes(status) ? status : undefined, offset: (page - 1) * limit, limit });
            const rows = (Array.isArray(result?.data) ? result.data : Array.isArray(result) ? (result as any) : []).map((p: any) => ({
                id: p.id, amount: p.amount, fee: p.fee, currency: p.currency, status: p.status, type: p.type, channel: p.channel,
                network: p.network, reference: p.reference_business ?? p.reference, name: p.customer?.accountName, account: p.customer?.accountNumber,
                message: p.provider_message ?? p.message, createdAt: p.created_at ?? p.createdAt,
            }));
            return { payments: rows, meta: result?.meta ?? null, page };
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

    private handle(fn: (req: Request) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req));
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
