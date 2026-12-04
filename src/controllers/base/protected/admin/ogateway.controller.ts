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
 *   GET  /balances            what each wallet holds
 *   POST /fund { amount }     a temporary account to send naira to (fills the NGN wallet)
 *   GET  /banks               banks it can pay naira to
 *   POST /withdraw            naira from the NGN wallet to a bank account
 * Converting between its wallets (e.g. KES → NGN) isn't in OGateway's API.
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
