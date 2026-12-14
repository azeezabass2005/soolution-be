import { Request, Response, NextFunction } from "express";
import RoleMiddleware, { allowed } from "../../../middlewares/role.middleware";
import BaseController from "../base-controller";
import KycApplicationService from "../../../services/kyc-application.service";
import transactionLimitService from "../../../services/transaction-limit.service";
import platformSettingsService from "../../../services/platform-settings.service";
import { TIER_NAME, USER_TIERS, tierLabel } from "../../../common/tier.constants";
import tierUpgradeService, { ZTierRevoke, ZUpgradeDecision, ZUpgradeRequest } from "../../../services/tier-upgrade.service";
import { MulterMiddleware } from "../../../middlewares/multer.middleware";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import { ROLE_MAP } from "../../../common/constant";
import { KYC_STEP, KycStep } from "../../../common/kyc.constants";
import { ZKycReview, ZKycStart, ZTierOverride } from "../../../validators/z-kyc";
import zodErrorHandler from "../../../validators/zod.error";

/**
 * KYC (individual) / KYB (business) applications.
 * `/me` routes are for the applicant; the rest are admin-only.
 */
class KycController extends BaseController {

    private kycService: KycApplicationService;

    constructor() {
        super();
        this.kycService = new KycApplicationService();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        if (!this.kycService) return;

        // Applicant routes
        this.router.get("/me", this.getMyApplication.bind(this));
        this.router.post("/me", this.startApplication.bind(this));
        this.router.patch("/me/steps/:step", this.saveStep.bind(this));
        this.router.post("/me/documents/:slot", MulterMiddleware.single("file"), MulterMiddleware.handleError, this.uploadDocument.bind(this));
        this.router.delete("/me/documents/:slot", this.removeDocument.bind(this));
        this.router.post("/me/submit", this.submit.bind(this));
        // The signed-in user's tier, today's usage and every tier's limit
        this.router.get("/tier", this.getMyTier.bind(this));
        // Whether an amount fits today's remaining limit (send/receive forms pre-check)
        this.router.get("/limit", this.checkLimit.bind(this));
        // Individuals: ask for the next tier (Tier 1 → 2 → 3)
        this.router.get("/upgrade-request", this.myUpgradeRequest.bind(this));
        this.router.post("/upgrade-request", this.requestUpgrade.bind(this));
        this.router.post("/upgrade-request/withdraw", this.withdrawUpgrade.bind(this));

        // Admin routes
        this.router.get("/", this.requireAdmin, this.listApplications.bind(this));
        this.router.get("/users/:userId/tier", this.requireAdmin, this.getUserTier.bind(this));
        this.router.patch("/users/:userId/tier", this.requireAdmin, this.overrideUserTier.bind(this));
        this.router.post("/users/:userId/tier/revoke", this.requireAdmin, this.revokeUpgrade.bind(this));
        this.router.get("/upgrade-requests", this.requireAdmin, this.listUpgradeRequests.bind(this));
        this.router.post("/upgrade-requests/:id/:decision(approve|reject)", this.requireAdmin, this.decideUpgrade.bind(this));
        this.router.get("/:id", this.requireAdmin, this.getApplication.bind(this));
        this.router.patch("/:id/status", this.requireAdmin, this.reviewApplication.bind(this));
    }

    /** KYC/KYB reviewers (the "kyc" permission) */
    // A method, not a field: the base controller registers routes before fields exist
    private requireAdmin(req: Request, res: Response, next: NextFunction) {
        return RoleMiddleware.can("kyc")(req, res, next);
    }

    private async getMyApplication(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const application = await this.kycService.findForUser(res.locals.userId);
            this.sendSuccess(res, { application: application ? await this.kycService.toClient(application) : null });
        } catch (error) {
            next(error);
        }
    }

    private async startApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { type, tier } = ZKycStart.parse(req.body);
            const application = await this.kycService.start(res.locals.user, type, tier);
            this.sendSuccess(res, { application: await this.kycService.toClient(application) }, 201);
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }

    private async saveStep(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const step = req.params.step as KycStep;
            if (!Object.values(KYC_STEP).includes(step)) {
                return next(errorResponseMessage.resourceNotFound("Step"));
            }
            const application = await this.kycService.saveStep(res.locals.userId, step, req.body?.data, req.body?.complete === true);
            this.sendSuccess(res, {
                message: req.body?.complete ? "Saved" : "Progress saved",
                application: await this.kycService.toClient(application),
            });
        } catch (error) {
            next(error);
        }
    }

    private async uploadDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const application = await this.kycService.uploadDocument(res.locals.userId, req.params.slot, req.file, req.body?.issueDate);
            this.sendSuccess(res, {
                message: "Document uploaded",
                application: await this.kycService.toClient(application),
            });
        } catch (error) {
            next(error);
        }
    }

    private async removeDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const application = await this.kycService.removeDocument(res.locals.userId, req.params.slot);
            this.sendSuccess(res, {
                message: "Document removed",
                application: await this.kycService.toClient(application),
            });
        } catch (error) {
            next(error);
        }
    }

    private async submit(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const application = await this.kycService.submit(res.locals.user);
            this.sendSuccess(res, {
                message: "Application submitted successfully",
                application: await this.kycService.toClient(application),
            });
        } catch (error) {
            next(error);
        }
    }

    private async checkLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const amount = Number(req.query.amount);
            const currency = typeof req.query.currency === "string" ? req.query.currency : "";
            if (!isFinite(amount) || amount <= 0 || !/^[A-Za-z]{3,4}$/.test(currency)) {
                return next(errorResponseMessage.payloadIncorrect("A positive amount and a currency code are required"));
            }
            // Optional second side of the transaction (e.g. the RMB amount alongside its NGN cost)
            const altAmount = Number(req.query.altAmount);
            const altCurrency = typeof req.query.altCurrency === "string" ? req.query.altCurrency : "";
            const amounts = [{ amount, currency }];
            if (isFinite(altAmount) && altAmount > 0 && /^[A-Za-z]{3,4}$/.test(altCurrency)) amounts.push({ amount: altAmount, currency: altCurrency });
            this.sendSuccess(res, await transactionLimitService.check(res.locals.userId, amounts));
        } catch (error) {
            next(error);
        }
    }

    private async tierOverview(userId: string) {
        const [status, limits] = await Promise.all([
            transactionLimitService.getStatus(userId),
            platformSettingsService.getTierDailyLimits(),
        ]);
        return {
            ...status,
            tiers: USER_TIERS.map((tier) => ({ tier, name: TIER_NAME[tier], limitNgn: limits[tier] })),
        };
    }

    private async myUpgradeRequest(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            this.sendSuccess(res, { request: await tierUpgradeService.mine(res.locals.userId) });
        } catch (error) {
            next(error);
        }
    }

    private async requestUpgrade(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const request = await tierUpgradeService.request(res.locals.userId, ZUpgradeRequest.parse(req.body ?? {}));
            this.sendSuccess(res, { message: "Request sent. We'll let you know once it's reviewed.", request });
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }

    private async withdrawUpgrade(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            this.sendSuccess(res, { message: "Request withdrawn", request: await tierUpgradeService.withdraw(res.locals.userId) });
        } catch (error) {
            next(error);
        }
    }

    private async listUpgradeRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const status = typeof req.query.status === "string" ? req.query.status : "pending";
            this.sendSuccess(res, { requests: await tierUpgradeService.list(status), pending: await tierUpgradeService.pendingCount() });
        } catch (error) {
            next(error);
        }
    }

    private async decideUpgrade(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { note } = ZUpgradeDecision.parse(req.body ?? {});
            const decision = req.params.decision as "approve" | "reject";
            const request = await tierUpgradeService.decide(req.params.id, decision, note, res.locals.user.id);
            this.sendSuccess(res, { message: decision === "approve" ? `Moved to ${tierLabel(request.toTier)}` : "Request declined", request });
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }

    /** Back to the tier before the latest upgrade */
    private async revokeUpgrade(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { reason } = ZTierRevoke.parse(req.body ?? {});
            const tier = await tierUpgradeService.revoke(req.params.userId, reason, res.locals.user.id);
            this.sendSuccess(res, { message: `Moved back to ${tierLabel(tier)}`, ...(await this.tierOverview(req.params.userId)) });
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }

    private async getMyTier(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            this.sendSuccess(res, await this.tierOverview(res.locals.userId));
        } catch (error) {
            next(error);
        }
    }

    private async getUserTier(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const user = await this.userService.findById(req.params.userId);
            if (!user) return next(errorResponseMessage.resourceNotFound("User"));
            this.sendSuccess(res, {
                ...(await this.tierOverview(user.id)),
                tierHistory: (await this.userService.tierHistory(user.id)).slice().reverse(),
            });
        } catch (error) {
            next(error);
        }
    }

    /** Admin override, e.g. to restore or restrict an account; recorded in the user's tier history */
    private async overrideUserTier(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { tier, reason } = ZTierOverride.parse(req.body);
            const user = await this.userService.findById(req.params.userId);
            if (!user) return next(errorResponseMessage.resourceNotFound("User"));
            await this.userService.setTier(user.id, tier, `Set by admin: ${reason}`, res.locals.user.id);
            this.sendSuccess(res, { message: `Moved to ${tierLabel(tier)}`, ...(await this.tierOverview(user.id)) });
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }

    private async listApplications(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { status, type, tier, search, page, limit } = req.query;
            const result = await this.kycService.adminList({
                status: status as string | undefined,
                type: type as string | undefined,
                tier: tier ? Number(tier) : undefined,
                search: search as string | undefined,
                page: page ? parseInt(page as string, 10) || 1 : 1,
                limit: limit ? parseInt(limit as string, 10) || 20 : 20,
            });
            this.sendSuccess(res, result);
        } catch (error) {
            next(error);
        }
    }

    private async getApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const application = await this.kycService.adminGet(req.params.id);
            // Company details and documents, and personal identity details, each need their own permission
            const hidden: string[] = [];
            if (!(await allowed(res, "kyc.company"))) {
                if (application.type === "business") application.general = {};
                application.ubos = [];
                application.directors = [];
                application.documents = [];
                // Earlier approved applications keep their details and documents too: only say what they were
                application.archive = (application.archive || []).map((entry: any) => ({ type: entry.type, tier: entry.tier, displayName: entry.displayName, reviewedAt: entry.reviewedAt, archivedAt: entry.archivedAt }));
                hidden.push("company");
            }
            if (!(await allowed(res, "users.identity"))) {
                application.personal = {};
                hidden.push("identity");
            }
            this.sendSuccess(res, { application: { ...application, hidden } });
        } catch (error) {
            next(error);
        }
    }

    private async reviewApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { status, note } = ZKycReview.parse(req.body);
            const application = await this.kycService.adminReview(res.locals.user, req.params.id, status, note);
            this.sendSuccess(res, { message: `Application marked as ${status.replace("_", " ")}`, application });
        } catch (error) {
            zodErrorHandlerOr(error, next);
        }
    }
}

/** Zod errors become 400s; everything else (including thrown ErrorResponses) passes through */
const zodErrorHandlerOr = (error: unknown, next: NextFunction) => {
    if (error && typeof error === "object" && "issues" in error) return zodErrorHandler(error, next);
    next(error);
};

export default new KycController().router;
