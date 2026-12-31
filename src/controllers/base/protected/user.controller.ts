import ledgerService from "../../../services/ledger.service";
import userActivityService from "../../../services/user-activity.service";
import { cleanAdjustments, type RateAdjustment } from "../../../common/user-rates";
import inboxService from "../../../services/inbox.service";
import adminActionCodesService, { type AdminAction } from "../../../services/admin-action-codes.service";
import paymentLinkService from "../../../services/payment-link.service";
import BaseController from "../base-controller";
import {Request, Response, NextFunction} from "express";
import errorResponseMessage from "../../../common/messages/error-response-message";
import { isUuid } from "../../../utils/id.utils";
import {ROLE_MAP} from "../../../common/constant";
import RoleMiddleware, { accessOf, allowed } from "../../../middlewares/role.middleware";
import { hasPermission, type Permission } from "../../../common/permissions";
import {userUpdateValidate} from "../../../validators";
import VerificationService from "../../../services/verification.service";
import { approvedBusinessName } from "../../../services/business-name.service";
import { USER_TIER } from "../../../common/tier.constants";
import rateLimit from "express-rate-limit";
import HashService from "../../../utils/hash.utils";
import UserService from "../../../services/user.service";
import NotificationService from "../../../utils/notification.utils";
import { passwordProblem } from "../../../common/password-policy";
import { clearAuthCookies } from "../../../utils/auth-cookies";
import { ErrorSeverity } from "../../../common/messages/error-response-message";
import logger from "../../../utils/logger.utils";
import adminUsersService from "../../../services/admin-users.service";
import userRepository from "../../../repositories/user.repository";
import { cleanCurrencyList } from "../../../common/operations";
import tierUpgradeService from "../../../services/tier-upgrade.service";
import nameChangeService from "../../../services/name-change.service";

/**
 * Controller handling authentication-related operations
 * @class UserController
 * @extends BaseController
 */
class UserController extends BaseController {

    verificationService: VerificationService;

    /**
     * Creates an instance of UserController
     */
    constructor() {
        super();
        this.setupRoutes();
        this.verificationService = new VerificationService();
    }

    /**
     * Sets up routes for authentication operations
     * @protected
     */
    protected setupRoutes(): void {
        // Get Current User route
        this.router.get("/current", this.getCurrentUser.bind(this));
        // Change password (needs the current one); signs out every device
        const changeLimiter = rateLimit({
            windowMs: 15 * 60 * 1000,
            max: 10,
            standardHeaders: true,
            legacyHeaders: false,
            message: { message: "Too many attempts. Please wait a few minutes and try again." },
        });
        this.router.post("/change-password", changeLimiter, this.changePassword.bind(this));
        // Their own name: whether they can change it, and changing it (unverified, no account number yet)
        this.router.get("/name", this.handleName("get"));
        this.router.patch("/name", changeLimiter, this.handleName("patch"));
        // Get All Users route
        this.router.get("/", RoleMiddleware.can("users.directory", "users.stats"), this.getAllUsers.bind(this));
        // Naira account numbers given out (Fincra), with when each was issued
        this.router.get("/account-numbers", RoleMiddleware.can("users.directory"), async (_req: Request, res: Response, next: NextFunction) => {
            try { this.sendSuccess(res, { accounts: await adminUsersService.accountNumbers() }); } catch (error) { next(error); }
        });
        // Manage KYC/KYB → Personal: every individual with a verified identity
        this.router.get("/personal-kyc", RoleMiddleware.can("kyc", "users.identity"), async (_req: Request, res: Response, next: NextFunction) => {
            try { this.sendSuccess(res, { users: await adminUsersService.personalVerified() }); } catch (error) { next(error); }
        });
        // Update user route
        this.router.patch("/:id", RoleMiddleware.can("users.account_controls"), userUpdateValidate,  this.updateUser.bind(this));
        // One user's money, wallets, activity and possible repeat sign-ups
        this.router.get("/:id/overview", RoleMiddleware.can("users.directory"), this.getOverview.bind(this));
        // What the customer did and tried (refused sends, failed checks, sign-ins…), newest first
        this.router.get("/:id/activity", RoleMiddleware.can("users.directory"), async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await userActivityService.timeline(String(req.params.id), Number(req.query.limit) || 200));
            } catch (error) {
                next(error);
            }
        });
        // The payment links a user has made (admins)
        this.router.get("/:id/payment-links", RoleMiddleware.can("users.payment_links"), async (req: Request, res: Response, next: NextFunction) => {
            try {
                if (!isUuid(String(req.params.id))) return next(errorResponseMessage.resourceNotFound("User"));
                return this.sendSuccess(res, { links: await paymentLinkService.list(String(req.params.id)) });
            } catch (error) {
                return next(error);
            }
        });
        // Suspend, freeze, or set a personal daily limit
        this.router.patch("/:id/controls", RoleMiddleware.can("users.account_controls", "users.daily_limit"), this.updateControls.bind(this));
        // Currencies turned off for one user (super admins: platform controls)
        this.router.put("/:id/currencies", RoleMiddleware.can("platform_controls"), this.setUserCurrencies.bind(this));
        // A customer's own rates: send / receive, one country or all, moved by a percentage
        this.router.put("/:id/rates", RoleMiddleware.can("platform_controls"), this.setUserRates.bind(this));
        // Destructive actions need a code emailed to the admin first: ask for it here
        this.router.post("/:id/action-code", RoleMiddleware.isStaff, this.requestActionCode.bind(this));
        // Take money out of a user's naira wallet (with a reason and the emailed code)
        this.router.post("/:id/debit", RoleMiddleware.can("users.debit"), this.debitUser.bind(this));
        this.router.post("/:id/credit", RoleMiddleware.can("users.credit"), this.creditUser.bind(this));
        // Delete a customer for good (super admins only, with the emailed code)
        this.router.delete("/:id", RoleMiddleware.isAdmin, this.deleteUser.bind(this));
        // Large-payout approvals for one user: exempt, or their own limit (super admins: platform controls)
        this.router.put("/:id/approval", RoleMiddleware.can("platform_controls"), this.setUserApproval.bind(this));
    }

    private async changePassword(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { currentPassword, newPassword } = req.body || {};
            const fail = (path: string, message: string) => errorResponseMessage.createError(400, message, ErrorSeverity.LOW, { issues: [{ path, message }] });
            if (typeof currentPassword !== "string" || !currentPassword) return next(fail("currentPassword", "Enter your current password"));

            const userService = new UserService();
            const user = await userService.findById(res.locals.user.id, { withSecrets: true });
            if (!user?.password) return next(errorResponseMessage.unauthorized());
            if (!(await HashService.verifyPassword(currentPassword, user.password))) {
                return next(fail("currentPassword", "That isn't your current password"));
            }
            const problem = passwordProblem(newPassword, user);
            if (problem) return next(fail("newPassword", problem));
            if (await HashService.verifyPassword(newPassword, user.password)) {
                return next(fail("newPassword", "Choose a password you haven't been using"));
            }

            const hashed = await HashService.hashPassword(newPassword);
            await userService.update(user.id, { password: hashed.password });
            // Every session ends, this one too: the user signs in again with the new password
            await userService.endAllSessions(user.id);
            clearAuthCookies(res);
            logger.info("Password changed", { userId: user.id });

            inboxService.toUser(user.id, { type: "security.password_changed", title: "Your password was changed", body: "You've been signed out on every device. If this wasn't you, contact support straight away." }).catch(() => undefined);
            new NotificationService().emailService.sendNotificationEmail(user.email, {
                name: user.firstName || "there",
                eyebrow: "Security",
                title: "Your password was changed",
                message: "Your Solution Pay password was just changed, and you've been signed out on every device. If this wasn't you, contact support@solutionpay.co straight away.",
            }).catch((error: any) => logger.warn("Password change notice failed", { error: error?.message }));

            return this.sendSuccess(res, { message: "Password changed. Sign in again with your new password." });
        } catch (error) {
            return next(error);
        }
    }

    private handleName(kind: "get" | "patch") {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                const userId = res.locals.user.id;
                if (kind === "get") return this.sendSuccess(res, await nameChangeService.selfEditable(userId));
                return this.sendSuccess(res, { message: "Name updated", ...(await nameChangeService.changeOwn(userId, req.body ?? {})) });
            } catch (error) {
                return next(error);
            }
        };
    }

    /**
     * Helper method to convert role number to role string
     * @private
     */
    private getRoleString(roleNumber: number): string {
        return Object.entries(ROLE_MAP).find(([_, v]) => v === roleNumber)?.[0] || 'Unknown';
    }

    /**
     * Retrieve the current user information.
     * @private
     */
    private async getCurrentUser(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const user = res.locals.user;

            if (!user) {
                return next(errorResponseMessage.unauthorized());
            }

            const { password, transactionPinHash, ...otherUserData } = user;

            const verificationData = await this.verificationService.latestForUser(user.id);

            const sanitizedUser = {
                ...otherUserData,
                role: this.getRoleString(user.role),
                /** Admins: super admin or staff, and what they can see and do (null for users) */
                access: user.role === ROLE_MAP.ADMIN ? await accessOf(res) : null,
                verificationData: verificationData ?? null,
                /** Shown instead of the person's name once a business account is approved */
                businessName: (user.tier >= USER_TIER.BUSINESS ? await approvedBusinessName(user.id) : undefined) ?? null,
            }
            
            return this.sendSuccess(res, {
                message: "User information retrieved successfully",
                user: sanitizedUser,
            })
        } catch (error) {
            return next(error)
        }
    }

    /**
     * Retrieve all users with role mapping
     * @private
     */
    private async getAllUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const access = await accessOf(res);
            const can = (p: Permission) => hasPermission(access, p);
            const users = await this.userService.listAll();
            // Money totals, latest KYC and possible repeat sign-ups, for the admin's columns
            const [stats, kyc, transacted] = await Promise.all([adminUsersService.moneyStats(), adminUsersService.kycStatuses(), adminUsersService.transactedIds()]);
            const seesIdentity = can("users.identity") || can("kyc");
            const heldNgn = Math.round([...stats.values()].reduce((sum, s) => sum + (s.balanceNgn || 0), 0) * 100) / 100;
            const duplicates = adminUsersService.duplicateIndex(users);
            const cleanUsers: any = []
            users.forEach(user => {
                if(user.email === "admin@solutionpay.co") return
                if(user.email === "test@gmail.com") return

                cleanUsers.push({
                    id: user.id,
                    email: user.email,
                    firstName: user.firstName,
                    lastName: user.lastName,
                    isVerified: user.isVerified,
                    isCompleted: user.isCompleted,
                    tier: user.tier,
                    isKYCDone: user.isKYCDone,
                    isKYCRejected: user.isKYCRejected,
                    kycRejectionReason: user.kycRejectionReason,
                    status: user.status,
                    phoneNumber: user.phoneNumber,
                    whatsappNumber: user.whatsappNumber,
                    countryOfOrigin: user.countryOfOrigin,
                    countryOfResidence: user.countryOfResidence,
                    purpose: user.purpose,
                    typeOfBusiness: user.typeOfBusiness,
                    monthlyVolume: user.monthlyVolume,
                    hearAboutUs: user.hearAboutUs,
                    hearAboutUsOther: user.hearAboutUsOther,
                    createdAt: user.createdAt,
                    /** Has had money come in (the dashboard's "Transacted") */
                    transacted: transacted.has(user.id),
                    role: this.getRoleString(user.role),
                    freeze: user.freeze ?? "none",
                    identityStatus: user.identity?.status ?? "unverified",
                    /** When their KYC (BVN / ID) was verified */
                    kycAt: user.identity?.verifiedAt ?? null,
                    hasProofOfAddress: !!user.identity?.proofOfAddress,
                    kyc: kyc.get(user.id) ?? null,
                    stats: stats.get(user.id) ?? null,
                    duplicateCount: duplicates.get(user.id)?.length ?? 0,
                    disabledCurrencies: user.disabledCurrencies ?? [],
                    rateAdjustments: user.rateAdjustments ?? [],
                    approvalExempt: user.approvalExempt ?? false,
                    approvalThresholdNgn: user.approvalThresholdNgn ?? null,
                });
            });

            // Each admin gets only the columns their role covers
            const visible = cleanUsers.map((u: any) => {
                const row = { ...u };
                if (!seesIdentity) { delete row.identityStatus; delete row.kycAt; delete row.hasProofOfAddress; row.kyc = null; delete row.kycRejectionReason; }
                if (!can("users.cards") && !can("users.balances")) row.stats = null;
                else if (row.stats && !can("users.balances")) row.stats = { ...row.stats, balanceNgn: null };
                else if (row.stats && !can("users.cards")) row.stats = { balanceNgn: row.stats.balanceNgn };
                if (!can("users.repeat_signups")) delete row.duplicateCount;
                if (!can("users.account_controls")) { delete row.freeze; }
                if (!can("platform_controls")) { delete row.rateAdjustments; delete row.disabledCurrencies; delete row.approvalExempt; delete row.approvalThresholdNgn; }
                return row;
            });

            return this.sendSuccess(res, {
                message: "All users retrieved successfully",
                // Without the directory, only the totals below
                users: can("users.directory") ? visible : [],
                summary: {
                    signedUp: cleanUsers.length,
                    // People, not accounts: repeat sign-ups (same phone, or same name and date of birth) count once
                    uniqueSignups: (() => {
                        const ids: string[] = cleanUsers.map((u: any) => u.id);
                        const parent = new Map<string, string>(ids.map((id) => [id, id]));
                        const root = (id: string): string => { let r = id; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(id, r); return r; };
                        for (const id of ids) for (const other of duplicates.get(id) ?? []) {
                            const otherId = other.userId;
                            if (otherId && parent.has(otherId)) parent.set(root(id), root(otherId));
                        }
                        return new Set(ids.map(root)).size;
                    })(),
                    identityVerified: cleanUsers.filter((u: any) => (u.tier ?? 0) >= 1 || u.isKYCDone).length,
                    // KYB applications in review plus individuals' tier requests
                    awaitingUpgradeReview: [...kyc.values()].filter((k) => k.status === "submitted" || k.status === "under_review").length
                        + await tierUpgradeService.pendingCount().catch(() => 0),
                    ...(can("users.stats") ? { heldNgn } : {}),
                },
            })
        } catch (error) {
            return next(error)
        }
    }

    private async getOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const overview = await adminUsersService.overview(String(req.params.id));
            return this.sendSuccess(res, await this.visibleOverview(overview, res));
        } catch (error) {
            return next(error);
        }
    }

    /** A user's overview with only the parts this admin may see (the rest are null) */
    private async visibleOverview(overview: Awaited<ReturnType<typeof adminUsersService.overview>>, res: Response) {
        const access = await accessOf(res);
        const can = (p: Permission) => hasPermission(access, p);
        const seesIdentity = can("users.identity") || can("kyc");
        const { identityStatus, hasProofOfAddress, freeze, freezeReason, dailyLimitOverrideNgn, ...user } = overview.user;
        return {
            user: {
                ...user,
                ...(seesIdentity ? { identityStatus, hasProofOfAddress } : {}),
                ...(can("users.account_controls") ? { freeze, freezeReason } : {}),
                ...(can("users.daily_limit") ? { dailyLimitOverrideNgn } : {}),
            },
            kyc: seesIdentity ? overview.kyc : null,
            stats: can("users.cards") ? (can("users.balances") ? overview.stats : { ...overview.stats, balanceNgn: null }) : null,
            wallets: can("users.balances") ? overview.wallets : null,
            duplicates: can("users.repeat_signups") ? overview.duplicates : null,
            transactions: can("users.transactions") ? overview.transactions : null,
            walletEntries: can("users.wallet_activity") ? overview.walletEntries : null,
        };
    }

    private async setUserApproval(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const target = await userRepository.findById(String(req.params.id));
            if (!target) return next(errorResponseMessage.resourceNotFound("User"));
            const body = req.body ?? {};
            const patch: { approvalExempt?: boolean; approvalThresholdNgn?: number | null } = {};
            if (body.exempt !== undefined) patch.approvalExempt = Boolean(body.exempt);
            if (body.thresholdNgn !== undefined) {
                if (body.thresholdNgn === null || body.thresholdNgn === "") patch.approvalThresholdNgn = null;
                else {
                    const n = Number(body.thresholdNgn);
                    if (!(n > 0) || n > 100_000_000_000) return next(errorResponseMessage.createError(400, "Enter this user's approval limit in naira, or leave it empty for the platform's", ErrorSeverity.LOW));
                    patch.approvalThresholdNgn = Math.round(n * 100) / 100;
                }
            }
            if (!Object.keys(patch).length) return next(errorResponseMessage.createError(400, "Nothing to change", ErrorSeverity.LOW));
            const updated = await userRepository.update(target.id, patch);
            logger.info("Admin changed a user's payout approvals", { adminId: res.locals.user?.id, userId: target.id, change: patch });
            return this.sendSuccess(res, { id: target.id, approvalExempt: updated?.approvalExempt ?? false, approvalThresholdNgn: updated?.approvalThresholdNgn ?? null });
        } catch (error) {
            return next(error);
        }
    }

    private async setUserCurrencies(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const target = await userRepository.findById(String(req.params.id));
            if (!target) return next(errorResponseMessage.resourceNotFound("User"));
            let off: string[];
            try {
                off = cleanCurrencyList(req.body?.off ?? []);
            } catch (error: any) {
                return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
            }
            await userRepository.update(target.id, { disabledCurrencies: off });
            logger.info("Admin changed a user's currencies", { adminId: res.locals.user?.id, userId: target.id, before: target.disabledCurrencies ?? [], after: off });
            return this.sendSuccess(res, { id: target.id, off, message: off.length ? `Turned off for this user: ${off.join(", ")}` : "Every currency is on for this user" });
        } catch (error) {
            return next(error);
        }
    }

    private async setUserRates(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const target = await userRepository.findById(String(req.params.id));
            if (!target) return next(errorResponseMessage.resourceNotFound("User"));
            let adjustments: RateAdjustment[];
            try {
                adjustments = cleanAdjustments(req.body?.adjustments ?? []);
            } catch (error: any) {
                return next(errorResponseMessage.createError(400, error.message, ErrorSeverity.LOW));
            }
            await userRepository.update(target.id, { rateAdjustments: adjustments } as any);
            logger.info("Admin changed a user's rates", { adminId: res.locals.user?.id, userId: target.id, before: target.rateAdjustments ?? [], after: adjustments });
            return this.sendSuccess(res, { id: target.id, adjustments, message: adjustments.length ? "Their rates are saved." : "They're back on the standard rates." });
        } catch (error) {
            return next(error);
        }
    }

    private async updateControls(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            if (String(req.params.id) === String(res.locals.user?.id) && req.body?.status === "suspended") {
                return next(errorResponseMessage.createError(400, "You can't suspend your own account.", ErrorSeverity.LOW));
            }
            // Suspend and freeze are account controls; a personal daily limit is its own permission
            const body = req.body ?? {};
            if ((body.status !== undefined || body.freeze !== undefined) && !(await allowed(res, "users.account_controls"))) {
                return next(errorResponseMessage.createError(403, "You can't change account controls", ErrorSeverity.HIGH));
            }
            if (body.dailyLimitOverrideNgn !== undefined && !(await allowed(res, "users.daily_limit"))) {
                return next(errorResponseMessage.createError(403, "You can't change daily limits", ErrorSeverity.HIGH));
            }
            await adminUsersService.updateControls(String(req.params.id), body, res.locals.user?.id);
            return this.sendSuccess(res, await this.visibleOverview(await adminUsersService.overview(String(req.params.id)), res));
        } catch (error) {
            return next(error);
        }
    }

    /**
     * Updates the user
     * @private
     */
    private async updateUser(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { status, role } = req.body;
            // Who's on the admin team is managed under Roles & staff (super admins only)
            if (role !== undefined && !(await accessOf(res)).superAdmin) {
                return next(errorResponseMessage.createError(403, "Only a super admin can change someone's role", ErrorSeverity.HIGH));
            }
            if (role !== undefined && String(req.params.id) === String(res.locals.user?.id)) {
                return next(errorResponseMessage.createError(400, "You can't change your own role", ErrorSeverity.LOW));
            }
            const user = await this.userService.update(req.params.id, {
                status,
                // Made an admin here = super admin; back to a user drops any staff role
                ...((role && role === "ADMIN") ? { role: ROLE_MAP.ADMIN, adminRoleId: null } : (role && role === "USER") ? { role: ROLE_MAP.USER, adminRoleId: null } : {}),
            });
            if(!user) {
                return next(errorResponseMessage.resourceNotFound("User not found"))
            }
            return this.sendSuccess(res, {
                user,
                message: "User updated successfully",
            })
        } catch (error) {
            return next(error)
        }
    }

    /** Emails the admin a code for deleting this user or resetting their verification */
    private async requestActionCode(req: Request, res: Response, next: NextFunction) {
        try {
            const action = String(req.body?.action || "") as AdminAction;
            if (action !== "delete_user" && action !== "reset_verification" && action !== "debit_balance" && action !== "credit_balance") {
                return next(errorResponseMessage.createError(400, "Unknown action", ErrorSeverity.LOW));
            }
            const access = await accessOf(res);
            const ok = action === "delete_user" ? access.superAdmin
                : action === "debit_balance" ? hasPermission(access, "users.debit")
                : action === "credit_balance" ? hasPermission(access, "users.credit")
                : hasPermission(access, "users.identity");
            if (!ok) return next(errorResponseMessage.createError(403, action === "delete_user" ? "Only a super admin can delete a user" : "You don't have permission to perform this action", ErrorSeverity.HIGH));
            const target = await this.userService.findById(req.params.id);
            if (!target) return next(errorResponseMessage.resourceNotFound("User"));
            this.sendSuccess(res, await adminActionCodesService.request(res.locals.user, action, target));
        } catch (error) {
            next(error);
        }
    }

    private async debitUser(req: Request, res: Response, next: NextFunction) {
        try {
            if (!isUuid(req.params.id)) return next(errorResponseMessage.resourceNotFound("User"));
            await adminActionCodesService.consume(res.locals.user.id, "debit_balance", req.params.id, req.body?.challengeId, req.body?.code);
            this.sendSuccess(res, await ledgerService.adminDebit({ userId: req.params.id, amount: Number(req.body?.amount), reason: String(req.body?.reason ?? ""), adminId: res.locals.user.id }));
        } catch (error) {
            next(error);
        }
    }

    private async creditUser(req: Request, res: Response, next: NextFunction) {
        try {
            if (!isUuid(req.params.id)) return next(errorResponseMessage.resourceNotFound("User"));
            await adminActionCodesService.consume(res.locals.user.id, "credit_balance", req.params.id, req.body?.challengeId, req.body?.code);
            // Logged with the admin's other changes (admin activity)
            this.sendSuccess(res, await ledgerService.adminCredit({ userId: req.params.id, amount: Number(req.body?.amount), reason: String(req.body?.reason ?? ""), payerReference: req.body?.payerReference ? String(req.body.payerReference) : undefined, adminId: res.locals.user.id }));
        } catch (error) {
            next(error);
        }
    }

    private async deleteUser(req: Request, res: Response, next: NextFunction) {
        try {
            if (!isUuid(req.params.id)) return next(errorResponseMessage.resourceNotFound("User"));
            await adminActionCodesService.consume(res.locals.user.id, "delete_user", req.params.id, req.body?.challengeId, req.body?.code);
            this.sendSuccess(res, await adminUsersService.deleteUser(res.locals.user.id, req.params.id));
        } catch (error) {
            next(error);
        }
    }
}
export default new UserController().router;
