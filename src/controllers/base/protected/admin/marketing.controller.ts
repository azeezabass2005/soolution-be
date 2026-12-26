import { Request, Response, NextFunction } from "express";
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import marketingService, { SEGMENTS, type Segment } from "../../../../services/marketing.service";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

const segmentOf = (raw: unknown): Segment => {
    const s = String(raw ?? "");
    if (!(s in SEGMENTS)) throw errorResponseMessage.createError(400, "Unknown group", ErrorSeverity.LOW);
    return s as Segment;
};

/** Sales & Marketing: groups, campaigns, outreach log, follow-ups and results */
class AdminMarketingController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.use(RoleMiddleware.can("marketing"));
        this.router.get("/segments", this.handle(async () => ({ segments: Object.entries(SEGMENTS).map(([key, label]) => ({ key, label })), counts: await marketingService.counts() })));
        this.router.get("/segments/:segment/people", this.handle((req) => marketingService.people(segmentOf(req.params.segment))));
        this.router.get("/campaigns", this.handle(() => marketingService.campaigns()));
        this.router.post("/campaigns", this.handle((req, res) => marketingService.send(res.locals.user, req.body ?? {})));
        this.router.post("/campaigns/:id/cancel", this.handle((req) => marketingService.cancelScheduled(String(req.params.id))));
        // The sign-up sequence: follow-ups N days after sign-up
        this.router.get("/sequence", this.handle(() => marketingService.steps()));
        this.router.post("/sequence", this.handle((req, res) => marketingService.addStep(res.locals.user, req.body ?? {})));
        this.router.patch("/sequence/:id", this.handle((req) => marketingService.updateStep(String(req.params.id), req.body ?? {})));
        this.router.delete("/sequence/:id", this.handle((req) => marketingService.deleteStep(String(req.params.id))));
        // Who heard from us fewer than twice in the last 7 days, and what's scheduled
        this.router.get("/coverage", this.handle(() => marketingService.coverage()));
        this.router.post("/outreach", this.handle((req, res) => marketingService.log(res.locals.user.id, req.body ?? {})));
        this.router.get("/outreach/:customerId", this.handle((req) => marketingService.history(req.params.customerId)));
        this.router.get("/follow-ups", this.handle((req, res) => marketingService.followUps(req.query.mine === "1" ? res.locals.user.id : undefined)));
        this.router.post("/follow-ups/:id/done", this.handle((req) => marketingService.completeFollowUp(req.params.id)));
        this.router.get("/performance", this.handle((req) => {
            const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
            const to = typeof req.query.to === "string" ? new Date(req.query.to) : undefined;
            return marketingService.performance(from && !isNaN(from.getTime()) ? from : undefined, to && !isNaN(to.getTime()) ? to : undefined);
        }));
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

export default new AdminMarketingController().router;
