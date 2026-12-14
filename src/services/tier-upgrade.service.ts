import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { tierUpgradeRequests, users } from "../db/schema";
import { exec } from "../repositories/utils";
import userRepository from "../repositories/user.repository";
import inboxService from "./inbox.service";
import platformSettingsService from "./platform-settings.service";
import NotificationService from "../utils/notification.utils";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import { USER_TIER, UserTier, isIndividualTier, isUserTier, tierLabel } from "../common/tier.constants";
import config from "../config/env.config";
import logger from "../utils/logger.utils";

type RequestRow = typeof tierUpgradeRequests.$inferSelect;

const escapeHtml = (value: unknown): string =>
    String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const badRequest = (message: string) => errorResponseMessage.createError(400, message, ErrorSeverity.LOW);
const formatNgn = (value: number) => `₦${value.toLocaleString("en-NG")}`;

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined);

/** All optional: we already hold everything Tier 1 collected */
export const ZUpgradeRequest = z.object({
    reason: optionalText(1000),
    socialHandle: optionalText(200),
    website: optionalText(300),
});

export const ZUpgradeDecision = z.object({
    note: z.string().trim().max(1000).optional(),
});

export const ZTierRevoke = z.object({
    reason: z.string({ required_error: "Please give a reason" }).trim().min(3, "Please give a reason").max(500),
});

/**
 * Individuals move Tier 1 → 2 → 3 one step at a time by asking; an admin
 * approves (the tier changes) or declines. Admins can also step anyone back to
 * the tier they had before their last upgrade.
 */
class TierUpgradeService {
    private notifications = new NotificationService();

    /** The user's latest request (pending or decided), for the tiers page */
    async mine(userId: string): Promise<RequestRow | null> {
        const [row] = await exec().select().from(tierUpgradeRequests)
            .where(eq(tierUpgradeRequests.user, userId))
            .orderBy(desc(tierUpgradeRequests.createdAt)).limit(1);
        return row ?? null;
    }

    async request(userId: string, body: z.infer<typeof ZUpgradeRequest>): Promise<RequestRow> {
        const user = await userRepository.findById(userId);
        if (!user) throw errorResponseMessage.resourceNotFound("User");
        const tier = (isUserTier(user.tier) ? user.tier : 0) as UserTier;
        if (tier < USER_TIER.TIER_1) throw badRequest("Verify your identity first. It takes about 2 minutes.");
        if (!isIndividualTier(tier)) throw badRequest(`You're on ${tierLabel(tier)}. Tier upgrades are for individual accounts.`);
        if (tier >= USER_TIER.TIER_3) throw badRequest("You're already on Tier 3, the highest individual tier. To go further, apply as a business.");

        const toTier = (tier + 1) as UserTier;
        try {
            const [row] = await exec().insert(tierUpgradeRequests).values({
                user: userId, fromTier: tier, toTier,
                reason: body.reason ?? null, socialHandle: body.socialHandle ?? null, website: body.website ?? null,
            }).returning();

            const name = `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email;
            await inboxService.toTeam("kyc", {
                type: "tier.upgrade_requested",
                title: `${tierLabel(toTier)} requested`,
                body: `${name} (${user.email}) asked to move from ${tierLabel(tier)} to ${tierLabel(toTier)}.`,
                link: "/dashboard/admin/users?manage=kyc",
            }).catch((error) => logger.warn("Tier upgrade: team notice failed", { error }));
            return row;
        } catch (error: any) {
            // The one-pending-per-user index
            if (String(error?.code ?? error?.cause?.code) === "23505") throw badRequest("You already have a request waiting for review.");
            throw error;
        }
    }

    async withdraw(userId: string): Promise<RequestRow> {
        const [row] = await exec().update(tierUpgradeRequests)
            .set({ status: "withdrawn", decidedAt: new Date(), updatedAt: new Date() })
            .where(and(eq(tierUpgradeRequests.user, userId), eq(tierUpgradeRequests.status, "pending")))
            .returning();
        if (!row) throw badRequest("There's no request waiting to withdraw.");
        return row;
    }

    /** Admin list, newest first, with who asked and their current tier */
    async list(status: string = "pending") {
        const where = status === "all" ? undefined : eq(tierUpgradeRequests.status, status as RequestRow["status"]);
        const rows = await exec().select({
            request: tierUpgradeRequests,
            user: { id: users.id, firstName: users.firstName, lastName: users.lastName, email: users.email, tier: users.tier },
        }).from(tierUpgradeRequests)
            .innerJoin(users, eq(users.id, tierUpgradeRequests.user))
            .where(where)
            .orderBy(desc(tierUpgradeRequests.createdAt))
            .limit(200);
        return rows.map(({ request, user }) => ({ ...request, user }));
    }

    async pendingCount(): Promise<number> {
        const [row] = await exec().select({ n: sql<number>`count(*)::int` }).from(tierUpgradeRequests).where(eq(tierUpgradeRequests.status, "pending"));
        return row?.n ?? 0;
    }

    async decide(id: string, decision: "approve" | "reject", note: string | undefined, adminId: string): Promise<RequestRow> {
        // Claim it first so two reviewers can't both act
        const [claimed] = await exec().update(tierUpgradeRequests)
            .set({ status: decision === "approve" ? "approved" : "rejected", decidedBy: adminId, decidedAt: new Date(), decisionNote: note ?? null, updatedAt: new Date() })
            .where(and(eq(tierUpgradeRequests.id, id), eq(tierUpgradeRequests.status, "pending")))
            .returning();
        if (!claimed) throw badRequest("This request has already been handled.");

        const user = await userRepository.findById(claimed.user);
        if (!user) throw errorResponseMessage.resourceNotFound("User");

        if (decision === "approve") {
            // Their tier changed since they asked (e.g. an admin moved them): don't jump over it
            if (user.tier !== claimed.fromTier) {
                await exec().update(tierUpgradeRequests).set({ status: "pending", decidedBy: null, decidedAt: null, decisionNote: null })
                    .where(eq(tierUpgradeRequests.id, id));
                throw badRequest(`This user is now on ${tierLabel(user.tier)}, not ${tierLabel(claimed.fromTier)}. Decline this request instead.`);
            }
            await userRepository.setTier(user.id, claimed.toTier, { reason: `Upgrade request approved${note ? `: ${note}` : ""}`, by: adminId });
        }
        await this.tellUser(user, claimed, decision, note);
        return claimed;
    }

    /**
     * Steps a user back to the tier they had before their latest upgrade
     * (Tier 3 → 2, Business → the individual tier they came from, …).
     */
    async revoke(userId: string, reason: string, adminId: string): Promise<UserTier> {
        const user = await userRepository.findById(userId);
        if (!user) throw errorResponseMessage.resourceNotFound("User");
        const current = user.tier as UserTier;
        if (current <= USER_TIER.TIER_1) throw badRequest(`This user is on ${tierLabel(current)}; there's no upgrade to revoke.`);

        // History is newest first: skip the entries at the current tier, the next one is where they were
        const history = await userRepository.listTierHistory(userId);
        const firstAtCurrent = history.findIndex((entry) => entry.tier === current);
        const before = firstAtCurrent === -1
            ? undefined
            : history.slice(firstAtCurrent).find((entry) => entry.tier !== current)?.tier;
        const previous = (before !== undefined && before < current && before >= USER_TIER.TIER_1
            ? before
            : isIndividualTier(current) ? current - 1 : USER_TIER.TIER_1) as UserTier;

        await userRepository.setTier(userId, previous, { reason: `Upgrade revoked by admin: ${reason}`, by: adminId });
        return previous;
    }

    private async tellUser(user: { id: string; email: string; firstName?: string | null }, request: RequestRow, decision: "approve" | "reject", note?: string) {
        const approved = decision === "approve";
        const limit = approved ? await platformSettingsService.getTierDailyLimitNgn(request.toTier).catch(() => undefined) : undefined;
        const limitText = limit === null ? "with no daily limit" : limit ? `with a daily limit of ${formatNgn(limit)}` : "";
        const title = approved ? `You're now on ${tierLabel(request.toTier)}` : `Your ${tierLabel(request.toTier)} request wasn't approved`;
        const body = approved
            ? `Your upgrade was approved${limitText ? `, ${limitText}` : ""}.`
            : note ? `Reason: ${note}` : "You can ask again later or contact support.";
        await inboxService.toUser(user.id, { type: approved ? "tier.upgraded" : "tier.upgrade_declined", title, body, link: "/kyc" })
            .catch((error) => logger.warn("Tier upgrade: user notice failed", { error }));
        try {
            await this.notifications.emailService.sendNotificationEmail(user.email, {
                title: approved ? `🎉 ${title}` : title,
                eyebrow: "Verification",
                name: user.firstName ?? undefined,
                message: approved
                    ? `Good news! Your account is now on <strong>${tierLabel(request.toTier)}</strong>${limitText ? `, ${limitText}` : ""}.`
                    : `We reviewed your request to move to ${tierLabel(request.toTier)} and couldn't approve it this time.`,
                additionalInfo: !approved && note ? `<strong>Reason:</strong> ${escapeHtml(note)}` : undefined,
                actionUrl: `${config.FRONTEND_URL}/kyc`,
                buttonText: approved ? "See my limit" : "View my tier",
            });
        } catch (error) {
            logger.error("Tier upgrade: email failed", { error });
        }
    }
}

export const tierUpgradeService = new TierUpgradeService();
export default tierUpgradeService;
