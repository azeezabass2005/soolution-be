import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import providerRoutesService from "../../../../services/provider-routes.service";
import { toProvider } from "../../../../common/provider-routes";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

/**
 * Admin: every currency's providers and the current choice (saving goes
 * through platform settings, `operations.routes`), and a live check of
 * whether a provider can handle a currency right now.
 */
class AdminProviderRoutesController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.can("pricing.api_currencies"));
        this.router.get("/", async (_req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await providerRoutesService.catalog());
            } catch (error) {
                next(error);
            }
        });
        this.router.post("/check", async (req: Request, res: Response, next: NextFunction) => {
            try {
                const { direction, currency, country } = req.body ?? {};
                // A provider code (y, f, o) or name
                const provider = toProvider(req.body?.provider);
                if (!provider || !["send", "receive"].includes(direction) || !/^[A-Z]{3}$/i.test(String(currency ?? ""))) {
                    throw errorResponseMessage.createError(400, "Pick a provider, a direction and a currency", ErrorSeverity.LOW);
                }
                const cc = country && /^[A-Z]{2}$/i.test(String(country)) ? String(country).toUpperCase() : null;
                this.sendSuccess(res, await providerRoutesService.check(provider, direction, String(currency).toUpperCase(), cc));
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new AdminProviderRoutesController().router;
