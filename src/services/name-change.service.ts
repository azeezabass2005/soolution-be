import { and, eq } from "drizzle-orm";
import { receiveAccounts } from "../db/schema";
import { exec } from "../repositories/utils";
import userRepository from "../repositories/user.repository";
import AuditLogService from "./audit-log.service";
import inboxService from "./inbox.service";
import NotificationService from "../utils/notification.utils";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import { IDENTITY_STATUS } from "../common/identity.constants";
import logger from "../utils/logger.utils";

/** Letters (any language), with spaces, hyphens, apostrophes and full stops inside; one letter is enough */
const NAME = /^\p{L}[\p{L}\p{M}' .-]*$/u;
const MAX = 60;

export interface NameInput { firstName?: unknown; lastName?: unknown }

/** Trimmed and single-spaced, or a 400 saying what's wrong */
export const cleanName = (value: unknown, label: string): string => {
    const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
    if (!name) throw errorResponseMessage.createError(400, `${label} is required`, ErrorSeverity.LOW);
    if (name.length > MAX) throw errorResponseMessage.createError(400, `${label} is too long`, ErrorSeverity.LOW);
    if (!NAME.test(name)) throw errorResponseMessage.createError(400, `${label} can only have letters, spaces, hyphens and apostrophes`, ErrorSeverity.LOW);
    return name;
};

/**
 * Correcting the name on an account. A user can fix their own while they're
 * unverified and have no account number of their own yet (an issued account
 * carries the name at the provider, and a verified name came from their ID).
 * After that, staff with the identity permission change it, with a reason.
 * Every change is in the audit log and the user is told.
 */
class NameChangeService {
    private auditLog = new AuditLogService();

    private async hasAccountNumber(userId: string): Promise<boolean> {
        const [row] = await exec().select({ id: receiveAccounts.id }).from(receiveAccounts)
            .where(and(eq(receiveAccounts.user, userId), eq(receiveAccounts.status, "active"))).limit(1);
        return !!row;
    }

    /** Whether the user can change it themselves, and if not, why */
    async selfEditable(userId: string): Promise<{ editable: boolean; reason?: string }> {
        const user = await userRepository.findById(userId);
        if (!user) return { editable: false, reason: "Account not found" };
        const status = user.identity?.status;
        if (status === IDENTITY_STATUS.VERIFIED) return { editable: false, reason: "Your name was confirmed by your verification. Contact support if it needs correcting." };
        if (status === IDENTITY_STATUS.PENDING) return { editable: false, reason: "Your verification is being checked. You can change your name if it doesn't pass." };
        if (await this.hasAccountNumber(userId)) return { editable: false, reason: "You have an account number in this name. Contact support if it needs correcting." };
        return { editable: true };
    }

    async changeOwn(userId: string, input: NameInput) {
        const firstName = cleanName(input.firstName, "First name");
        const lastName = cleanName(input.lastName, "Last name");
        const allowed = await this.selfEditable(userId);
        if (!allowed.editable) throw errorResponseMessage.createError(403, allowed.reason || "Your name can't be changed here", ErrorSeverity.LOW);
        return this.apply(userId, { firstName, lastName }, { by: userId, self: true });
    }

    async adminChange(adminId: string, userId: string, input: NameInput & { reason?: unknown }) {
        const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : "";
        if (reason.length < 3) throw errorResponseMessage.createError(400, "Please give a reason; it's kept in the audit log", ErrorSeverity.LOW);
        const firstName = cleanName(input.firstName, "First name");
        const lastName = cleanName(input.lastName, "Last name");
        const result = await this.apply(userId, { firstName, lastName }, { by: adminId, reason });
        // Account numbers already issued keep the name they were opened in, at the provider
        return { ...result, accountNumberKeepsOldName: await this.hasAccountNumber(userId) };
    }

    private async apply(userId: string, next: { firstName: string; lastName: string }, meta: { by: string; self?: boolean; reason?: string }) {
        const user = await userRepository.findById(userId);
        if (!user) throw errorResponseMessage.resourceNotFound("User");
        const before = { firstName: user.firstName, lastName: user.lastName };
        if (before.firstName === next.firstName && before.lastName === next.lastName) {
            return { firstName: next.firstName, lastName: next.lastName, changed: false };
        }
        await userRepository.update(userId, next);
        await this.auditLog.logAction(undefined, userId, "PROFILE_NAME_CHANGED", before, next, undefined, undefined, meta)
            .catch((error: any) => logger.warn("Name change audit log failed", { userId, error: error?.message }));
        logger.info("Profile name changed", { userId, by: meta.self ? "user" : "admin" });

        // Told in the app and by email, so a change they didn't make is noticed
        const message = meta.self
            ? `Your account name was changed to ${next.firstName} ${next.lastName}. If this wasn't you, contact support@solutionpay.co straight away.`
            : `Our team corrected your account name to ${next.firstName} ${next.lastName}. If you didn't ask for this, contact support@solutionpay.co.`;
        inboxService.toUser(userId, { type: "security.name_changed", title: "Your account name was changed", body: message }).catch(() => undefined);
        new NotificationService().emailService.sendNotificationEmail(user.email, {
            name: next.firstName,
            eyebrow: "Security",
            title: "Your account name was changed",
            message,
        }).catch((error: any) => logger.warn("Name change notice failed", { error: error?.message }));
        return { firstName: next.firstName, lastName: next.lastName, changed: true };
    }
}

export default new NameChangeService();
