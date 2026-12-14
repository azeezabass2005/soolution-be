import crypto from "crypto";
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { adminActionCodes } from "../db/schema";
import { exec, isUuid } from "../repositories/utils";
import config from "../config/env.config";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import EmailService from "../utils/email.utils";
import logger from "../utils/logger.utils";

export type AdminAction = "delete_user" | "reset_verification" | "debit_balance" | "credit_balance";

const TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
/** Codes an admin can ask for in a row before waiting */
const RESEND_GAP_MS = 30_000;

const ACTION_WORDS: Record<AdminAction, string> = {
    delete_user: "delete the account of",
    reset_verification: "reset the identity verification of",
    debit_balance: "take money out of the wallet of",
    credit_balance: "put money into the wallet of",
};

const hashCode = (id: string, code: string) => crypto.createHmac("sha256", config.JWT_SECRET).update(`admin-action:${id}:${code}`).digest("hex");
const newCode = () => (config.IS_LOCAL ? "000000" : crypto.randomInt(0, 1_000_000).toString().padStart(6, "0"));
const sameHash = (a: string, b: string) => {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Confirmation codes for destructive admin actions on a user: the admin asks
 * for one, it's emailed to them, and the action only goes ahead with it. A
 * code works once, for 10 minutes, for that admin, action and user only.
 */
class AdminActionCodesService {
    private email = new EmailService();

    async request(admin: { id: string; email: string; firstName?: string }, action: AdminAction, target: { id: string; firstName?: string; lastName?: string; email?: string }) {
        const [last] = await exec().select().from(adminActionCodes)
            .where(and(eq(adminActionCodes.adminId, admin.id), eq(adminActionCodes.action, action), eq(adminActionCodes.targetUserId, target.id)))
            .orderBy(desc(adminActionCodes.createdAt)).limit(1);
        if (last && !last.consumedAt && Date.now() - new Date(last.createdAt).getTime() < RESEND_GAP_MS) {
            throw errorResponseMessage.createError(429, "A code was just sent. Wait a few seconds before asking for another.", ErrorSeverity.LOW);
        }
        // Only the newest code for this action works
        await exec().update(adminActionCodes).set({ consumedAt: new Date() })
            .where(and(eq(adminActionCodes.adminId, admin.id), eq(adminActionCodes.action, action), eq(adminActionCodes.targetUserId, target.id), isNull(adminActionCodes.consumedAt)));
        const id = crypto.randomUUID();
        const code = newCode();
        const expiresAt = new Date(Date.now() + TTL_MS);
        await exec().insert(adminActionCodes).values({ id, adminId: admin.id, action, targetUserId: target.id, codeHash: hashCode(id, code), expiresAt });
        const who = `${target.firstName ?? ""} ${target.lastName ?? ""}`.trim() || target.email || "this user";
        await this.email.sendNotificationEmail(admin.email, {
            title: `${code} is your code to confirm an admin action`,
            name: admin.firstName || "there",
            message: `Use ${code} to ${ACTION_WORDS[action]} ${who}${target.email ? ` (${target.email})` : ""}. It works for 10 minutes. If you didn't ask for this, don't share it and tell the team.`,
            type: "admin.action_code",
        } as any, undefined, { internal: true }).catch((error: any) => logger.warn("Couldn't email an admin action code", { action, error: error?.message }));
        logger.info("Admin action code sent", { adminId: admin.id, action, targetUserId: target.id });
        return { challengeId: id, expiresAt, sentTo: admin.email };
    }

    /** Checks and uses a code; throws when it's wrong, used, expired, or for something else */
    async consume(adminId: string, action: AdminAction, targetUserId: string, challengeId: unknown, rawCode: unknown) {
        const code = String(rawCode ?? "").replace(/\s+/g, "");
        if (typeof challengeId !== "string" || !isUuid(challengeId) || !/^\d{6}$/.test(code)) {
            throw errorResponseMessage.createError(400, "Enter the 6-digit code we emailed you", ErrorSeverity.LOW, { code: "CODE_REQUIRED" });
        }
        // Count the try first, so guesses are limited even if two arrive at once
        const [row] = await exec().update(adminActionCodes)
            .set({ attempts: sql`${adminActionCodes.attempts} + 1` })
            .where(and(
                eq(adminActionCodes.id, challengeId), eq(adminActionCodes.adminId, adminId), eq(adminActionCodes.action, action),
                eq(adminActionCodes.targetUserId, targetUserId), isNull(adminActionCodes.consumedAt),
                gt(adminActionCodes.expiresAt, new Date()), lt(adminActionCodes.attempts, MAX_ATTEMPTS),
            ))
            .returning();
        if (!row) throw errorResponseMessage.createError(400, "This code has expired or was already used. Ask for a new one.", ErrorSeverity.LOW, { code: "CODE_EXPIRED" });
        if (!sameHash(row.codeHash, hashCode(row.id, code))) {
            const left = MAX_ATTEMPTS - row.attempts;
            throw errorResponseMessage.createError(400, left > 0 ? `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Ask for a new one.", ErrorSeverity.LOW, { code: "CODE_WRONG" });
        }
        const [used] = await exec().update(adminActionCodes).set({ consumedAt: new Date() })
            .where(and(eq(adminActionCodes.id, row.id), isNull(adminActionCodes.consumedAt))).returning();
        if (!used) throw errorResponseMessage.createError(400, "This code was already used. Ask for a new one.", ErrorSeverity.LOW, { code: "CODE_EXPIRED" });
    }
}

export default new AdminActionCodesService();
