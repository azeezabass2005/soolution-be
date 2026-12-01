import { Request, Response, NextFunction } from "express";
import BaseController from "../base-controller";
import pushService from "../../../services/push.service";

/** Turning push notifications on and off for this device */
class PushController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/key", this.handle(async () => ({ publicKey: await pushService.publicKey() })));
        this.router.post("/subscribe", this.handle((req, res) => pushService.subscribe(res.locals.user.id, req.body ?? {}, req.get("user-agent"))));
        this.router.post("/unsubscribe", this.handle((req, res) => pushService.unsubscribe(res.locals.user.id, req.body?.endpoint)));
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res));
            } catch (error) {
                next(error);
            }
        };
    }
}

export default new PushController().router;
