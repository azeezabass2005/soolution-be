import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import WhatsAppService from "../../../../utils/whatsapp.utils";

/**
 * GET /protected/admin/whatsapp — whether our WhatsApp sender is linked, and
 * when it isn't, the code to scan (super admins only; it's never logged).
 */
class AdminWhatsAppController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", RoleMiddleware.isAdmin, async (_req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await WhatsAppService.getInstance().linkStatus());
            } catch (error) {
                next(error);
            }
        });
    }
}

export default new AdminWhatsAppController().router;
