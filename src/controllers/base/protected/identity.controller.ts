import { Request, Response, NextFunction } from "express";
import RoleMiddleware from "../../../middlewares/role.middleware";
import BaseController from "../base-controller";
import { MulterMiddleware } from "../../../middlewares/multer.middleware";
import identityService from "../../../services/identity.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";
import { ROLE_MAP } from "../../../common/constant";
import adminActionCodesService from "../../../services/admin-action-codes.service";
import nameChangeService from "../../../services/name-change.service";

/**
 * BVN verification (Smile ID) that unlocks Tier 1.
 *   GET  /            the signed-in user's verification state
 *   POST /bvn         submit a BVN and NIN with selfie images
 *   GET  /transfer-details   what YellowCard transfers still need (never the numbers)
 *   POST /transfer-details   complete them: BVN, NIN, date of birth, address
 *   GET  /users/:id   admin: a user's state and recent checks
 *   POST /users/:id/reset-attempts   admin: let a user try again
 *   POST /users/:id/reset-verification   admin: back to Unverified with nothing on file
 */
class IdentityController extends BaseController {

    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        this.router.get("/", this.getStatus.bind(this));
        this.router.post("/bvn", this.submitBvn.bind(this));
        // Proof of address, uploaded before the selfie (kept for review, not verified)
        this.router.post("/proof-of-address", MulterMiddleware.single("file"), MulterMiddleware.handleError, this.uploadProofOfAddress.bind(this));
        this.router.get("/transfer-details", this.getTransferDetails.bind(this));
        this.router.post("/transfer-details", this.submitTransferDetails.bind(this));
        this.router.get("/users/:userId", this.requireAdmin, this.getUserIdentity.bind(this));
        this.router.post("/users/:userId/reset-attempts", this.requireAdmin, this.resetAttempts.bind(this));
        this.router.post("/users/:userId/reset-verification", this.requireAdmin, this.resetVerification.bind(this));
        // Correcting a user's name (with a reason; audit-logged, and the user is told)
        this.router.post("/users/:userId/name", this.requireAdmin, this.changeName.bind(this));
    }

    /** Identity verification inside user management (the "users.identity" permission) */
    // A method, not a field: the base controller registers routes before fields exist
    private requireAdmin(req: Request, res: Response, next: NextFunction) {
        return RoleMiddleware.can("users.identity")(req, res, next);
    }

    private async getStatus(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            this.sendSuccess(res, await identityService.getStatus(res.locals.user.id));
        } catch (error) {
            next(error);
        }
    }

    private async uploadProofOfAddress(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const proof = await identityService.uploadProofOfAddress(res.locals.user, req.file);
            this.sendSuccess(res, { proofOfAddress: proof });
        } catch (error) {
            return next(error);
        }
    }

    private async submitBvn(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const status = await identityService.submitBvn(res.locals.user, req.body?.bvn, req.body?.images, req.body?.nin, { dob: req.body?.dob, address: req.body?.address });
            this.sendSuccess(res, { message: "We're checking your details. This usually takes a minute or two.", ...status }, 201);
        } catch (error) {
            next(error);
        }
    }

    private async getTransferDetails(_req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            this.sendSuccess(res, await identityService.transferDetails(res.locals.user.id));
        } catch (error) {
            next(error);
        }
    }

    private async submitTransferDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const details = await identityService.submitTransferDetails(res.locals.user, {
                bvn: req.body?.bvn, nin: req.body?.nin, dob: req.body?.dob, address: req.body?.address, phone: req.body?.phone,
            });
            this.sendSuccess(res, { message: details.complete ? "Your details are saved" : "Saved. A few details are still missing.", ...details });
        } catch (error) {
            next(error);
        }
    }

    private async getUserIdentity(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const user = await this.userService.findById(req.params.userId);
            if (!user) return next(errorResponseMessage.resourceNotFound("User"));
            this.sendSuccess(res, await identityService.adminSummary(user.id));
        } catch (error) {
            next(error);
        }
    }

    private async resetVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
            if (reason.length < 3) return next(errorResponseMessage.createError(400, "Please give a reason", ErrorSeverity.LOW));
            const user = await this.userService.findById(req.params.userId);
            if (!user) return next(errorResponseMessage.resourceNotFound("User"));
            // Only with the code emailed to this admin, so it isn't done by mistake
            await adminActionCodesService.consume(res.locals.user.id, "reset_verification", user.id, req.body?.challengeId, req.body?.code);
            this.sendSuccess(res, { message: "Verification reset", ...(await identityService.adminResetVerification(res.locals.user, user.id, reason.slice(0, 500))) });
        } catch (error) {
            next(error);
        }
    }

    private async changeName(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const result = await nameChangeService.adminChange(res.locals.user.id, String(req.params.userId), req.body ?? {});
            this.sendSuccess(res, { message: result.changed ? "Name updated" : "That's already their name", ...result });
        } catch (error) {
            next(error);
        }
    }

    private async resetAttempts(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
            if (reason.length < 3) return next(errorResponseMessage.createError(400, "Please give a reason", ErrorSeverity.LOW));
            const user = await this.userService.findById(req.params.userId);
            if (!user) return next(errorResponseMessage.resourceNotFound("User"));
            this.sendSuccess(res, { message: "Attempts reset", ...(await identityService.adminResetAttempts(res.locals.user, user.id, reason.slice(0, 500))) });
        } catch (error) {
            next(error);
        }
    }
}

export default new IdentityController().router;
