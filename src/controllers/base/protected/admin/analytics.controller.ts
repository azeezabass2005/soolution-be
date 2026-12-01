import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import analyticsService from "../../../../services/analytics.service";

/** Stats & Analytics: everything in one response, kept for a minute (the queries scan the history) */
class AdminAnalyticsController extends BaseController {
    private cache: { at: number; data: unknown } | null = null;

    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", RoleMiddleware.can("analytics"), this.get.bind(this));
    }

    private async get(req: Request, res: Response, next: NextFunction) {
        try {
            const fresh = req.query.refresh === "1";
            if (!fresh && this.cache && Date.now() - this.cache.at < 60_000) return this.sendSuccess(res, this.cache.data);
            const data = await analyticsService.all();
            this.cache = { at: Date.now(), data };
            this.sendSuccess(res, data);
        } catch (error) {
            next(error);
        }
    }
}

export default new AdminAnalyticsController().router;
