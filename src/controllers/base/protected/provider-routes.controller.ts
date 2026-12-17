import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import providerRoutesService from "../../../services/provider-routes.service";

/** Which provider handles each currency each way, so the app shows the matching form */
class ProviderRoutesController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", async (_req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await providerRoutesService.table());
            } catch (error) {
                next(error);
            }
        });
        // What the admin switched off (bank, mobile money, single networks) on each route's provider
        this.router.get("/methods", async (_req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await providerRoutesService.methodsTable());
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new ProviderRoutesController().router;
