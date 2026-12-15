import { NextFunction, Request, Response } from "express";
import BaseController from "../base-controller";
import RoleMiddleware from "../../../middlewares/role.middleware";
import TransactionRateLimitMiddleware from "../../../middlewares/transaction-rate-limit.middleware";
import ghanaAccountService from "../../../services/ghana-account.service";

/**
 * The customer's own Ghana account number (feature "ghana_account"):
 *   GET  /protected/ghana-account                 whether they have it, the account, rate and fee, the latest name request
 *   POST /protected/ghana-account                 { accountName } open it (the name is set once)
 *   POST /protected/ghana-account/name-requests   { name, reason } ask for a new name
 * Admin (/protected/ghana-account/admin…, user account controls):
 *   GET  /admin                                   who has it, every account, name requests
 *   POST /admin/users                             { email, on } turn it on or off for a user
 *   POST /admin/name-requests/:id/(approve|reject) { note }
 */
class GhanaAccountController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        const admin = RoleMiddleware.can("users.account_controls");
        this.router.get("/", this.handle((_req, res) => ghanaAccountService.status(res.locals.user)));
        this.router.post("/", TransactionRateLimitMiddleware.checkTransactionRateLimit, this.handle((req, res) => ghanaAccountService.create(res.locals.user, req.body?.accountName), 201));
        // Asking for a Ghana account number (an admin approves)
        this.router.post("/access-requests", this.handle((req, res) => ghanaAccountService.requestAccess(res.locals.user, req.body), 201));
        this.router.post("/name-requests", this.handle((req, res) => ghanaAccountService.requestNameChange(res.locals.user, req.body?.name, req.body?.reason), 201));

        this.router.get("/admin", admin, this.handle(() => ghanaAccountService.overview()));
        this.router.get("/admin/balances", admin, this.handle(async () => ({ currency: "GHS", balances: await ghanaAccountService.balances() })));
        this.router.post("/admin/users", admin, this.handle((req, res) => ghanaAccountService.grant(req.body?.email, req.body?.on !== false, res.locals.user.id)));
        this.router.post("/admin/access-requests/:id/:decision(approve|reject)", admin, this.handle((req, res) =>
            ghanaAccountService.decideAccess(req.params.id, req.params.decision === "approve", res.locals.user.id, req.body?.note)));
        this.router.post("/admin/name-requests/:id/:decision(approve|reject)", admin, this.handle((req, res) =>
            ghanaAccountService.decide(req.params.id, req.params.decision === "approve", res.locals.user.id, req.body?.note)));
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>, status = 200) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res), status);
            } catch (error) {
                next(error);
            }
        };
    }
}

export default new GhanaAccountController().router;
