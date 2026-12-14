import { Request, Response, NextFunction } from "express";
import adminActivityService from "../../../../services/admin-activity.service";
const q = (v: unknown) => (typeof v === "string" ? v : undefined);
import BaseController from "../../base-controller";
import RoleMiddleware from "../../../../middlewares/role.middleware";
import adminAccessService from "../../../../services/admin-access.service";
import userRepository from "../../../../repositories/user.repository";
import errorResponseMessage, { ErrorSeverity } from "../../../../common/messages/error-response-message";

/**
 * Team & Roles (the "roles" permission), mounted at /protected/admin/team.
 * Every admin can read their own activity and sign-ins under /me (Monitoring):
 *   GET    /permissions           what roles can include
 *   GET    /roles                 roles with member counts
 *   POST   /roles                 create { name, description?, permissions[] }
 *   PUT    /roles/:id             update
 *   DELETE /roles/:id             delete (refused while anyone has it)
 *   GET    /staff                 everyone on the team
 *   POST   /staff                 add an existing account { email, role: "super_admin" | roleId }
 *   PATCH  /staff/:userId         change their role { role }
 *   DELETE /staff/:userId         take them off the team
 *   GET    /invites               open invitations
 *   POST   /invites               invite by email { email, role }
 *   DELETE /invites/:id           revoke
 */
class AdminTeamController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        // Monitoring: every admin sees where they're signed in and what they've done
        this.router.get("/me/activity", RoleMiddleware.isStaff, this.handle((req, res) => adminActivityService.list({ adminId: res.locals.user.id, q: q(req.query.q), from: q(req.query.from), to: q(req.query.to), before: q(req.query.before), limit: Number(req.query.limit) || undefined })));
        this.router.get("/me/sessions", RoleMiddleware.isStaff, this.handle(async (_req, res) => (await adminActivityService.sessions()).filter((a: any) => a.id === res.locals.user.id)));
        this.router.post("/me/sign-out", RoleMiddleware.isStaff, this.handle((_req, res) => adminActivityService.signOutEverywhere(res.locals.user.id, res.locals.user.id)));
        // Team & Roles: super admins, and staff given it (who can't give more than they have)
        this.router.use(RoleMiddleware.can("roles"));
        this.router.get("/permissions", this.handle(() => adminAccessService.permissionCatalog()));
        this.router.get("/roles", this.handle(() => adminAccessService.listRoles()));
        this.router.post("/roles", this.handle((req, res) => adminAccessService.createRole(req.body, res.locals.user.id), 201));
        this.router.put("/roles/:id", this.handle((req, res) => adminAccessService.updateRole(req.params.id, req.body, res.locals.user.id)));
        this.router.delete("/roles/:id", this.handle((req, res) => adminAccessService.deleteRole(req.params.id, res.locals.user.id)));
        this.router.get("/staff", this.handle(() => adminAccessService.listStaff()));
        this.router.post("/staff", this.handle((req, res) => adminAccessService.assign(req.body, res.locals.user.id)));
        this.router.patch("/staff/:userId", this.handle((req, res) => adminAccessService.changeRole(req.params.userId, req.body, res.locals.user.id)));
        this.router.delete("/staff/:userId", this.handle((req, res) => adminAccessService.removeFromTeam(req.params.userId, res.locals.user.id)));
        this.router.get("/invites", this.handle(() => adminAccessService.listInvites()));
        this.router.post("/invites", this.handle((req, res) => adminAccessService.invite(req.body, res.locals.user.id), 201));
        this.router.delete("/invites/:id", this.handle((req, res) => adminAccessService.revokeInvite(req.params.id, res.locals.user.id)));
        // What admins did, and where they're signed in
        this.router.get("/activity", this.handle((req) => adminActivityService.list({ adminId: q(req.query.adminId), q: q(req.query.q), from: q(req.query.from), to: q(req.query.to), before: q(req.query.before), limit: Number(req.query.limit) || undefined })));
        this.router.get("/sessions", this.handle(() => adminActivityService.sessions()));
        this.router.post("/sessions/:userId/sign-out", this.handle(async (req, res) => {
            // Only a super admin signs out a super admin
            const [actor, target] = await Promise.all([adminAccessService.accessFor(res.locals.user), userRepository.findById(String(req.params.userId))]);
            if (!actor.superAdmin && target && !target.adminRoleId) throw errorResponseMessage.createError(403, "Only a super admin can sign out a super admin", ErrorSeverity.MEDIUM);
            return adminActivityService.signOutEverywhere(req.params.userId, res.locals.user.id);
        }));
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown> | unknown, status = 200) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res), status);
            } catch (error) {
                next(error);
            }
        };
    }
}

export default new AdminTeamController().router;
