import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import platformSettingsService from "../../../../services/platform-settings.service";
import { OperationsError } from "../../../../common/operations";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

/**
 * Which sections the admin dashboard shows (mounted at /protected/admin/dashboard-layout).
 * Every staff member reads it; admins who run platform controls change it for everyone.
 *   GET /        { hidden: string[] }
 *   PUT /        { hidden: string[] }
 */
class AdminDashboardLayoutController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.isStaff);
        this.router.get("/", async (_req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, (await platformSettingsService.getOperations()).adminDashboard);
            } catch (error) {
                next(error);
            }
        });
        this.router.put("/", RoleMiddleware.can("platform_controls"), async (req: Request, res: Response, next: NextFunction) => {
            try {
                await platformSettingsService.updateSettings({ operations: { adminDashboard: { hidden: req.body?.hidden } } } as any, res.locals.user?.id);
                this.sendSuccess(res, (await platformSettingsService.getOperations()).adminDashboard);
            } catch (error) {
                if (error instanceof OperationsError) return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
                next(error);
            }
        });
    }
}

export default new AdminDashboardLayoutController().router;
