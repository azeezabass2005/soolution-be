import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import accountNamesService from "../../../services/account-names.service";

/**
 * GET /protected/account-name?currency=GHS&number=+233244123456&network=MTN&kind=momo&country=GH
 * The name on a wallet or account, when we know it (an earlier successful
 * payment, or the provider's lookup). `accountName` is null when we don't.
 */
class AccountNamesController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", async (req: Request, res: Response, next: NextFunction) => {
            try {
                const text = (v: unknown, max = 40) => (typeof v === "string" ? v.trim().slice(0, max) : "");
                const currency = text(req.query.currency, 3).toUpperCase();
                const number = text(req.query.number);
                if (!/^[A-Z]{3}$/.test(currency) || !/\d{6,}/.test(number.replace(/\D/g, ""))) return this.sendSuccess(res, { accountName: null });
                const found = await accountNamesService.lookup({
                    currency,
                    number,
                    kind: req.query.kind === "bank" ? "bank" : "momo",
                    network: text(req.query.network, 60) || undefined,
                    country: text(req.query.country, 2).toUpperCase() || null,
                });
                this.sendSuccess(res, { accountName: found?.accountName ?? null, source: found?.source ?? null });
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new AccountNamesController().router;
