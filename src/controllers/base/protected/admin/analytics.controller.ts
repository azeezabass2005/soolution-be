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
        // How sign-ups heard about us and why they joined, optionally between dates: ?from=…&to=…
        this.router.get("/sources", RoleMiddleware.can("analytics"), this.sources.bind(this));
        // When transactions happen (weekday × hour, day of month, month), optionally between dates
        this.router.get("/timing", RoleMiddleware.can("analytics"), this.timing.bind(this));
    }

    private async timing(req: Request, res: Response, next: NextFunction) {
        try {
            const from = req.query.from ? String(req.query.from) : undefined;
            const to = req.query.to ? String(req.query.to) : undefined;
            this.sendSuccess(res, await analyticsService.timing(from, to));
        } catch (error) {
            if (error instanceof RangeError) return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
            next(error);
        }
    }

    private async sources(req: Request, res: Response, next: NextFunction) {
        try {
            const from = req.query.from ? String(req.query.from) : undefined;
            const to = req.query.to ? String(req.query.to) : undefined;
            this.sendSuccess(res, await analyticsService.sources(from, to));
        } catch (error) {
            if (error instanceof RangeError) return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
            next(error);
        }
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
