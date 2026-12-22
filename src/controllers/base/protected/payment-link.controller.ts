import { NextFunction, Request, Response } from "express";
import BaseController from "../base-controller";
import paymentLinkService from "../../../services/payment-link.service";

/**
 * The calling user's payment links. A link lets someone pay them without an
 * account: the payer opens it and fills in the details the user would
 * otherwise enter in the receive form.
 */
class PaymentLinkController extends BaseController {
    constructor() {
        super();
    }

    protected setupRoutes(): void {
        this.router.get("/", this.list.bind(this));
        this.router.post("/", this.create.bind(this));
        this.router.patch("/:id", this.update.bind(this));
        this.router.delete("/:id", this.remove.bind(this));
    }

    private async list(_req: Request, res: Response, next: NextFunction) {
        try {
            const links = await paymentLinkService.list(res.locals.userId);
            this.sendSuccess(res, { links });
        } catch (error) {
            next(error);
        }
    }

    private async create(req: Request, res: Response, next: NextFunction) {
        try {
            const link = await paymentLinkService.create(res.locals.userId, req.body);
            this.sendSuccess(res, { link, message: "Payment link created" }, 201);
        } catch (error) {
            next(error);
        }
    }

    /** Delete a link: payers can no longer open it; its past payments stay in history */
    private async remove(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await paymentLinkService.remove(res.locals.userId, req.params.id);
            this.sendSuccess(res, { ...result, message: "Link deleted" });
        } catch (error) {
            next(error);
        }
    }

    /** Turn a link off (or back on), or change its details */
    private async update(req: Request, res: Response, next: NextFunction) {
        try {
            const link = await paymentLinkService.update(res.locals.userId, req.params.id, req.body);
            const toggled = req.body && typeof req.body === "object" && "active" in req.body;
            this.sendSuccess(res, { link, message: toggled ? (link.active ? "Link turned on" : "Link turned off") : "Link updated" });
        } catch (error) {
            next(error);
        }
    }
}

export default new PaymentLinkController().router;
