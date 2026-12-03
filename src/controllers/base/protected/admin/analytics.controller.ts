import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import analyticsService from "../../../../services/analytics.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

/** Stats & Analytics: everything in one response, kept for a minute (the queries scan the history) */
class AdminAnalyticsController extends BaseController {
    private cache: { at: number; data: unknown } | null = null;

    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", RoleMiddleware.can("analytics"), this.get.bind(this));
        // Dates the admin picks: ?from=2026-11-01&to=2026-11-30
        this.router.get("/range", RoleMiddleware.can("analytics"), this.range.bind(this));
    }

    private async range(req: Request, res: Response, next: NextFunction) {
        try {
            this.sendSuccess(res, await analyticsService.range(String(req.query.from ?? ""), String(req.query.to ?? "")));
        } catch (error) {
            if (error instanceof RangeError) return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
            next(error);
        }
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
