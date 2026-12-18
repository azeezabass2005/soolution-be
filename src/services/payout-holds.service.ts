import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { payoutHolds } from "../db/schema";
import type { Executor } from "../db/client";
import { withTransaction } from "../db/transaction";
import transactionRepository from "../repositories/transaction.repository";
import transactionDetailRepository from "../repositories/transaction-detail.repository";
import { TRANSACTION_STATUS } from "../common/constant";
import { PROVIDER_LABELS, toProvider, type Provider } from "../common/provider-routes";
import { exec, isUuid } from "../repositories/utils";
import userRepository from "../repositories/user.repository";
import platformSettingsService from "./platform-settings.service";
import inboxService from "./inbox.service";
import NotificationService from "../utils/notification.utils";
import config from "../config/env.config";
import logger from "../utils/logger.utils";
import attentionService from "./attention.service";
import { hasPermission } from "../common/permissions";

export type HoldKind = "yellowcard_send" | "ghs_send" | "ogateway_send" | "spotflow_send" | "withdrawal";
export type PayoutHold = typeof payoutHolds.$inferSelect;
type HoldInput = typeof payoutHolds.$inferInsert;

const PROVIDER_BY_KIND: Record<HoldKind, Provider> = {
    yellowcard_send: "yellowcard", ghs_send: "fincra", ogateway_send: "ogateway", spotflow_send: "spotflow", withdrawal: "fincra",
};

export const holdProvider = (hold: Pick<PayoutHold, "kind" | "payload">): Provider =>
    toProvider(hold.payload.provider) ?? PROVIDER_BY_KIND[hold.kind];

const formatNgn = (n: number) => `₦${n.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

/**
 * Whether a payout needs an admin first, and the holds waiting for one. The
 * send and withdrawal flows ask `needsApproval` once the money is taken; if
 * it does, they call `hold` instead of the provider. Approving and rejecting
 * live in approval.service (they need the flows to finish the job).
 */
class PayoutHoldsService {
    private notifications = new NotificationService();

    /** The approval limit for this user (NGN): their own, else the platform's; null = never held */
    async thresholdFor(userId: string): Promise<number | null> {
        const [user, ops] = await Promise.all([userRepository.findById(userId), platformSettingsService.getOperations()]);
        if (!user || user.approvalExempt) return null;
        const own = user.approvalThresholdNgn;
        const limit = typeof own === "number" && own > 0 ? own : ops.approvals.thresholdNgn;
        return limit > 0 ? limit : null;
    }

    /** Over the limit: the payout waits for an admin */
    async needsApproval(userId: string, amountNgn: number): Promise<boolean> {
        const limit = await this.thresholdFor(userId);
        return limit !== null && amountNgn > limit;
    }

    /** Records the hold and tells the team (in the app and by email) */
    async hold(input: Omit<HoldInput, "user"> & { userId: string }): Promise<PayoutHold> {
        const { userId, ...values } = input;
        const [row] = await exec().insert(payoutHolds).values({ ...values, user: userId }).returning();
        await this.notifyHeld(row);
        return row;
    }

    /** Store the liquidity hold and its transaction status together. */
    async waitForFunds(input: HoldInput & { transactionId: string }) {
        const result = await withTransaction(async (tx) => {
            const waiting = await transactionRepository.updateIfStatus(input.transactionId, TRANSACTION_STATUS.PENDING, {
                status: TRANSACTION_STATUS.WAITING_FOR_FUNDS,
            }, tx);
            if (!waiting) return undefined;
            if (input.kind === "ogateway_send" || input.kind === "spotflow_send") {
                await transactionDetailRepository.updateByTransactionId(input.transactionId, { providerStatus: "waiting_for_funds" }, tx);
            }

            const existing = await this.openForTransaction(input.transactionId, tx);
            if (!existing) {
                const [hold] = await tx.insert(payoutHolds).values(input).returning();
                return { waiting, alert: hold };
            }

            const wasWaitingForFunds = existing.payload.waitingFor === "liquidity";
            const payload = { ...existing.payload, ...input.payload };
            if (!wasWaitingForFunds) {
                payload.approval = { by: existing.decidedBy, at: existing.decidedAt };
            }
            const provider = PROVIDER_LABELS[holdProvider({ kind: input.kind, payload })];
            const [hold] = await tx.update(payoutHolds).set({
                status: "pending", decidedBy: null, decidedAt: null,
                payload,
                note: `Waiting for funds at ${provider}: ${input.payload.reason}`,
            }).where(eq(payoutHolds.id, existing.id)).returning();
            return { waiting, alert: wasWaitingForFunds ? undefined : hold };
        });
        if (result?.alert) await this.notifyHeld(result.alert);
        return result?.waiting;
    }

    /**
     * A withdrawal the provider refused for lack of balance: the money stays
     * taken and the customer sees it in progress; it's retried with the other
     * payouts waiting for funds. The team is told the first time only.
     */
    async waitWithdrawalForFunds(input: { userId: string; walletTransactionId: string; reference: string; amountNgn: number; amount: number; recipient?: string; ctx: unknown; reason: string; provider?: Provider }) {
        const payload = { ctx: input.ctx, waitingFor: "liquidity", provider: input.provider ?? "fincra", reason: input.reason };
        const note = `Waiting for funds at ${PROVIDER_LABELS[input.provider ?? "fincra"]}: ${input.reason}`;
        const alert = await withTransaction(async (tx) => {
            const [existing] = await tx.select().from(payoutHolds)
                .where(and(eq(payoutHolds.walletTransactionId, input.walletTransactionId), inArray(payoutHolds.status, ["pending", "approving"] as any)));
            if (existing) {
                const wasWaiting = existing.payload?.waitingFor === "liquidity";
                const merged = { ...existing.payload, ...payload, ...(wasWaiting ? {} : { approval: { by: existing.decidedBy, at: existing.decidedAt } }) };
                const [row] = await tx.update(payoutHolds).set({ status: "pending", decidedBy: null, decidedAt: null, payload: merged, note })
                    .where(eq(payoutHolds.id, existing.id)).returning();
                return wasWaiting ? undefined : row;
            }
            const [row] = await tx.insert(payoutHolds).values({
                kind: "withdrawal", user: input.userId, walletTransactionId: input.walletTransactionId, reference: input.reference,
                amountNgn: input.amountNgn, amount: input.amount, currency: "NGN", recipient: input.recipient, payload, note,
            }).returning();
            return row;
        });
        if (alert) await this.notifyHeld(alert);
    }

    private async notifyHeld(input: PayoutHold) {
        const what = input.kind === "withdrawal" ? "withdrawal" : `${input.currency} send`;
        const waiting = input.payload?.waitingFor === "liquidity";
        const provider = PROVIDER_LABELS[holdProvider(input)];
        const message = waiting
            ? `${input.reference}: ${input.currency} ${Number(input.amount).toLocaleString("en-US")} (${formatNgn(input.amountNgn)})${input.recipient ? ` to ${input.recipient}` : ""} couldn't go out: ${provider}'s balance is too low. The customer sees it as pending. It goes out on its own once the balance is topped up, or retry it from Approvals.`
            : `${input.reference}: ${formatNgn(input.amountNgn)} ${what}${input.recipient ? ` to ${input.recipient}` : ""} is over the approval limit. The money is held from the customer's wallet until you approve or reject it.`;
        Promise.resolve().then(() => this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
            title: waiting ? `Waiting for funds at ${provider}: ${formatNgn(input.amountNgn)} ${what}` : `Approval needed: ${formatNgn(input.amountNgn)} ${what}`,
            message,
            type: waiting ? "liquidity.waiting" : "approval.needed",
            permission: "transactions",
            actionUrl: `${config.FRONTEND_URL}/dashboard/admin/transactions?tab=approvals`,
            buttonText: "Review it",
        } as any, config.ADMIN_PHONE_NUMBERS)).catch(() => undefined);
        logger.info(waiting ? "Payout held for provider funds" : "Payout held for approval", { holdId: input.id, kind: input.kind, reference: input.reference, amountNgn: input.amountNgn });
        if (waiting) return;
        await inboxService.toUser(input.user, {
            type: "approval.waiting",
            title: input.kind === "withdrawal" ? "Your withdrawal is being reviewed" : "Your transfer is being reviewed",
            body: `${input.reference} is over the amount we review before sending. It goes out as soon as it's approved; we'll tell you.`,
            link: input.kind === "withdrawal" ? "/dashboard/user/wallet" : "/dashboard/user/transactions",
            data: { reference: input.reference },
        }).catch(() => undefined);
    }

    async list(status: "pending" | "decided" = "pending", limit = 100) {
        const statuses = status === "pending" ? ["pending", "approving"] : ["approved", "rejected", "failed"];
        return exec().select().from(payoutHolds).where(inArray(payoutHolds.status, statuses as any)).orderBy(desc(payoutHolds.createdAt)).limit(limit);
    }

    /** Whether a wallet withdrawal is waiting for approval */
    async isHeld(walletTransactionId: string): Promise<boolean> {
        if (!isUuid(walletTransactionId)) return false;
        const [row] = await exec().select({ id: payoutHolds.id }).from(payoutHolds)
            .where(and(eq(payoutHolds.walletTransactionId, walletTransactionId), inArray(payoutHolds.status, ["pending", "approving"] as any))).limit(1);
        return !!row;
    }

    async pendingCount(): Promise<number> {
        const [row] = await exec().select({ n: count() }).from(payoutHolds).where(and(eq(payoutHolds.status, "pending"), sql`coalesce(${payoutHolds.payload}->>'waitingFor', '') <> 'liquidity'`));
        return Number(row?.n ?? 0);
    }

    /** Payouts waiting for a provider's balance to be topped up: how many, and their naira value */
    async waitingForLiquidity(): Promise<{ count: number; amountNgn: number; holds: PayoutHold[] }> {
        const holds = await exec().select().from(payoutHolds)
            .where(and(eq(payoutHolds.status, "pending"), sql`${payoutHolds.payload}->>'waitingFor' = 'liquidity'`))
            .orderBy(payoutHolds.createdAt);
        return { count: holds.length, amountNgn: Math.round(holds.reduce((s, h) => s + Number(h.amountNgn), 0) * 100) / 100, holds };
    }

    /** The hold still open for a transaction (waiting, or being decided), if any */
    async openForTransaction(transactionId: string, tx?: Executor): Promise<PayoutHold | undefined> {
        if (!isUuid(transactionId)) return undefined;
        const [row] = await exec(tx).select().from(payoutHolds)
            .where(and(eq(payoutHolds.transactionId, transactionId), inArray(payoutHolds.status, ["pending", "approving"] as any)));
        return row;
    }

    /** Takes a pending hold for deciding (only one admin can); undefined if it's gone or decided */
    async claim(id: string, by: string, tx?: Executor): Promise<PayoutHold | undefined> {
        if (!isUuid(id)) return undefined;
        const [row] = await exec(tx).update(payoutHolds).set({ status: "approving", decidedBy: by, decidedAt: new Date() })
            .where(and(eq(payoutHolds.id, id), eq(payoutHolds.status, "pending"))).returning();
        return row;
    }

    async finish(id: string, status: "approved" | "rejected" | "failed", note?: string, tx?: Executor) {
        await exec(tx).update(payoutHolds).set({ status, note: note ?? null })
            .where(and(eq(payoutHolds.id, id), eq(payoutHolds.status, "approving")));
    }

    async releaseClaim(id: string) {
        await exec().update(payoutHolds).set({ status: "pending", decidedBy: null, decidedAt: null })
            .where(and(eq(payoutHolds.id, id), eq(payoutHolds.status, "approving")));
    }

    /** The customer hears what happened */
    async tellUser(hold: PayoutHold, outcome: "approved", reason?: string) {
        const what = hold.kind === "withdrawal" ? "withdrawal" : "transfer";
        await inboxService.toUser(hold.user, {
            type: `approval.${outcome}`,
            title: outcome === "approved" ? `Your ${what} is on its way` : `Your ${what} wasn't sent`,
            body: outcome === "approved"
                ? `${hold.reference} was approved and is being sent.`
                : `${hold.reference}: ${reason || "it couldn't be completed"}. The money is back in your wallet.`,
            link: hold.kind === "withdrawal" ? "/dashboard/user/wallet" : "/dashboard/user/transactions",
        });
    }
}

const payoutHoldsService = new PayoutHoldsService();

// Held payouts put a red dot on Transactions for admins who handle them
attentionService.register(async (access): Promise<Record<string, number>> => {
    if (!hasPermission(access, "transactions")) return {};
    const [pendingApprovals, waiting] = await Promise.all([payoutHoldsService.pendingCount(), payoutHoldsService.waitingForLiquidity()]);
    // Payouts stuck because a provider's balance is too low (and how much they add up to, in naira)
    return { pendingApprovals, awaitingLiquidity: waiting.count, awaitingLiquidityNgn: waiting.amountNgn };
});

export default payoutHoldsService;
