import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import marketingService from "../../../services/marketing.service";

/** The unsubscribe link in update / offer emails (signed per user; no sign-in needed) */
class UnsubscribeController extends BaseController {
    constructor() {
        super();
        this.router.post("/", async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await marketingService.unsubscribe(req.body?.u, req.body?.t));
            } catch (error) {
                next(error);
            }
        });
    }

    protected setupRoutes(): void {}
}

export default new UnsubscribeController().router;
