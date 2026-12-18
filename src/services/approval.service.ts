import payoutHoldsService, { holdProvider, type PayoutHold } from "./payout-holds.service";
import walletSendService from "./wallet-send.service";
import identityService from "./identity.service";
import transactionRepository from "../repositories/transaction.repository";
import transactionDetailRepository from "../repositories/transaction-detail.repository";
import userRepository from "../repositories/user.repository";
import { SYSTEM_ACCOUNT_CODES, TRANSACTION_STATUS, WEBHOOK_PROVIDER, fincraPayoutInflightCode, ogPaymentInflightCode, spotflowPayoutInflightCode } from "../common/constant";
import type { TransactionStatus } from "../types/enums";
import type { Executor } from "../db/client";
import { withTransaction } from "../db/transaction";
import { PROVIDER_CODE } from "../common/provider-routes";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import providerHealthService from "./provider-health.service";
import logger from "../utils/logger.utils";

const gone = () => errorResponseMessage.createError(409, "Someone has already decided this one, or it no longer exists.", ErrorSeverity.LOW);
const waitsForLiquidity = (hold: PayoutHold) => hold.payload.waitingFor === "liquidity";

/**
 * Approving or rejecting a large payout held for an admin. Approving sends it
 * through the same code a payout under the limit uses; rejecting (or a
 * provider refusing it) returns the money to the user's wallet. Only one admin
 * can decide a hold: the first to claim it.
 */
class ApprovalService {
    private async services() {
        const [{ default: TransactionService }, { default: WalletService }] = await Promise.all([
            import("./transaction.service"),
            import("./wallet.service"),
        ]);
        return { transactions: new TransactionService(), wallets: new WalletService() };
    }

    async approve(holdId: string, adminId: string) {
        const hold = await payoutHoldsService.claim(holdId, adminId);
        if (!hold) throw gone();
        const waitingForFunds = waitsForLiquidity(hold);
        logger.info(waitingForFunds ? "Retrying a payout waiting for funds" : "Admin approved a held payout", { holdId, adminId, kind: hold.kind, reference: hold.reference });
        try {
            const sent = await this.send(hold);
            if (sent?.status === TRANSACTION_STATUS.WAITING_FOR_FUNDS) {
                return { id: hold.id, outcome: "waiting" as const, message: "The provider's balance is still too low. It stays waiting and goes out once it's topped up." };
            }
            if (sent?.status === TRANSACTION_STATUS.FAILED) return this.finishFailed(hold, "The provider refused it");
            await payoutHoldsService.finish(hold.id, "approved");
            if (waitingForFunds && hold.currency && (sent?.status === TRANSACTION_STATUS.COMPLETED || (sent?.status === TRANSACTION_STATUS.PROCESSING && sent.details?.providerStatus !== "unknown"))) {
                providerHealthService.clear(holdProvider(hold), "send", hold.currency);
            }
            // A payout that was only waiting for funds doesn't need an "approved" message: the customer hears when it lands
            if (!waitingForFunds) await payoutHoldsService.tellUser(hold, "approved");
            return { id: hold.id, outcome: "approved" as const, message: waitingForFunds ? "Sent." : "Approved and sent." };
        } catch (error: any) {
            if (hold.transactionId) {
                const status = (await transactionRepository.findById(hold.transactionId))?.status;
                if (status === TRANSACTION_STATUS.AWAITING_APPROVAL || status === TRANSACTION_STATUS.WAITING_FOR_FUNDS) {
                    await payoutHoldsService.releaseClaim(hold.id);
                    throw error;
                }
                if (status !== TRANSACTION_STATUS.FAILED) {
                    logger.error("Payout could not be confirmed after releasing the hold", { holdId, reference: hold.reference, status, error: error?.message });
                    throw error;
                }
            }
            return this.finishFailed(hold, error?.message || "The provider refused it");
        }
    }

    private async finishFailed(hold: PayoutHold, reason: string) {
        await payoutHoldsService.finish(hold.id, "failed", reason);
        return { id: hold.id, outcome: "failed" as const, message: `The payout couldn't be sent: ${reason}. Check the transaction for its refund status.` };
    }

    private async moveHeldTransaction(hold: PayoutHold, patch: { status: TransactionStatus; failedAt?: Date; cancelReason?: string }, tx?: Executor) {
        const id = hold.transactionId!;
        if (waitsForLiquidity(hold)) {
            const moved = await transactionRepository.updateIfStatus(id, TRANSACTION_STATUS.WAITING_FOR_FUNDS, patch, tx);
            if (moved) return moved;
        }
        // Older liquidity holds used the same transaction status as genuine approvals.
        return transactionRepository.updateIfStatus(id, TRANSACTION_STATUS.AWAITING_APPROVAL, patch, tx);
    }

    private async send(hold: PayoutHold) {
        const { transactions, wallets } = await this.services();
        const ctx = hold.payload.ctx;
        if (hold.kind === "withdrawal") {
            const outcome = await wallets.sendWithdrawalPayout({ id: hold.walletTransactionId! }, ctx);
            return outcome === "waiting" ? { status: TRANSACTION_STATUS.WAITING_FOR_FUNDS } as any : undefined;
        }
        const [details, kycPerson] = await Promise.all([
            transactionDetailRepository.findByTransactionId(hold.transactionId!),
            hold.kind === "yellowcard_send" ? identityService.yellowCardPerson(hold.user) : null,
        ]);
        const transaction = await withTransaction(async (tx) => {
            const released = await this.moveHeldTransaction(hold, { status: TRANSACTION_STATUS.PENDING }, tx);
            if (!released) throw gone();
            // A reference refused for low funds may already exist at YellowCard.
            if (hold.kind === "yellowcard_send" && waitsForLiquidity(hold)) {
                const base = String(hold.payload.baseSequenceId ?? ctx.sequenceId).replace(/-r[0-9a-z]+$/, "");
                ctx.sequenceId = `${base}-r${Date.now().toString(36)}`;
                await transactionDetailRepository.updateByTransactionId(hold.transactionId!, { ycSequenceId: ctx.sequenceId }, tx);
            }
            return released;
        });
        if (hold.kind === "yellowcard_send") {
            return transactions.submitYellowCardSend(ctx, kycPerson, transaction, details);
        } else if (hold.kind === "ogateway_send") {
            // Each try gets its own reference at OGateway (submitOGatewayPayout sets it)
            return transactions.submitOGatewayPayout(ctx, transaction, details);
        } else if (hold.kind === "spotflow_send") {
            // Each try gets its own reference at Spotflow (submitSpotflowPayout sets it)
            return transactions.submitSpotflowPayout(ctx, transaction, details);
        } else {
            return transactions.submitGhsPayout(ctx, transaction, details);
        }
    }

    /**
     * Retries every payout waiting for provider funds (oldest first), as if an
     * admin had pressed approve. Run by the sweeper every few minutes; ones that
     * still find too little stay waiting.
     */
    async retryWaitingForFunds(by = "system"): Promise<{ sent: number; waiting: number }> {
        const { holds } = await payoutHoldsService.waitingForLiquidity();
        let sent = 0;
        let waiting = 0;
        const shortBalances = new Set<string>();
        for (const hold of holds) {
            const provider = holdProvider(hold);
            // OGateway has a separate funding wallet per payout currency.
            const balance = provider === "ogateway" ? `${provider}:${hold.currency}` : provider;
            if (shortBalances.has(balance)) continue;
            try {
                // The system retries as "nobody" (all zeros); an admin pressing Retry is recorded as them
                const result = await this.approve(hold.id, by === "system" ? "00000000-0000-0000-0000-000000000000" : by);
                if (result.outcome === "approved") {
                    sent += 1;
                }
                else if (result.outcome === "waiting") { waiting += 1; shortBalances.add(balance); }
            } catch (error: any) {
                logger.warn("Retrying a payout waiting for funds failed", { holdId: hold.id, error: error?.message });
            }
        }
        if (sent || waiting) logger.info("Payouts waiting for funds retried", { sent, waiting });
        return { sent, waiting };
    }

    async reject(holdId: string, adminId: string, rawReason: unknown) {
        const reason = String(rawReason ?? "").trim().slice(0, 300);
        if (reason.length < 3) throw errorResponseMessage.createError(400, "Say why it's rejected (the customer sees it).", ErrorSeverity.LOW);
        const hold = await withTransaction(async (tx) => {
            const claimed = await payoutHoldsService.claim(holdId, adminId, tx);
            if (!claimed) throw gone();
            if (claimed.kind !== "withdrawal") await this.rejectSend(claimed, reason, tx);
            return claimed;
        });
        if (hold.kind === "withdrawal") {
            const { wallets } = await this.services();
            await wallets.processWithdrawalFailure("", hold.reference, `Rejected: ${reason}`);
            await payoutHoldsService.finish(hold.id, "rejected", reason);
        }
        logger.info("Admin rejected a held payout", { holdId, adminId, kind: hold.kind, reference: hold.reference, reason });
        // The user hears it was rejected (with the reason) from the notifier, once
        return { id: hold.id, outcome: "rejected" as const, message: "Rejected. The money went back to the customer's wallet." };
    }

    private async rejectSend(hold: PayoutHold, reason: string, tx: Executor) {
        const rejected = await this.moveHeldTransaction(hold, { status: TRANSACTION_STATUS.FAILED, failedAt: new Date(), cancelReason: reason }, tx);
        if (!rejected) throw gone();
        await transactionDetailRepository.updateByTransactionId(hold.transactionId!, hold.kind === "yellowcard_send" ? { ycStatus: "failed" } as any : { providerStatus: "failed" }, tx);
        await walletSendService.refund(hold.walletTransactionId!, `Rejected: ${reason}`, hold.kind === "yellowcard_send"
            ? { feeAmount: Number(hold.payload.ctx?.feeAmount) || 0, providerAccountCode: SYSTEM_ACCOUNT_CODES.YC_FLOAT_NGN, externalRef: { provider: WEBHOOK_PROVIDER.YELLOWCARD, id: hold.reference } }
            : hold.kind === "ogateway_send"
            ? { providerAccountCode: ogPaymentInflightCode(String(hold.payload.ctx?.currency || hold.currency)), externalRef: { provider: WEBHOOK_PROVIDER.OGATEWAY, id: hold.reference } }
            : hold.kind === "spotflow_send"
            ? { providerAccountCode: spotflowPayoutInflightCode(String(hold.payload.ctx?.currency || hold.currency)), externalRef: { provider: WEBHOOK_PROVIDER.SPOTFLOW, id: hold.reference } }
            : { providerAccountCode: fincraPayoutInflightCode(String(hold.payload.ctx?.currency || "GHS")), externalRef: { provider: WEBHOOK_PROVIDER.FINCRA, id: hold.reference } }, tx);
        await payoutHoldsService.finish(hold.id, "rejected", reason, tx);
    }

    /** Held payouts with who they're for */
    async list(status: "pending" | "decided") {
        const holds = await payoutHoldsService.list(status);
        const people = new Map((await userRepository.findManyByIds([...new Set(holds.map((h) => h.user))])).map((u) => [u.id, u]));
        return holds.map((h) => {
            const u = people.get(h.user);
            return {
                id: h.id, kind: h.kind, reference: h.reference, status: h.status, note: h.note,
                amountNgn: h.amountNgn, amount: h.amount, currency: h.currency, recipient: h.recipient,
                transactionId: h.transactionId, createdAt: h.createdAt, decidedAt: h.decidedAt,
                // Waiting for a provider's balance rather than for an admin's yes
                waitingForFunds: waitsForLiquidity(h) ? { provider: PROVIDER_CODE[holdProvider(h)], reason: h.payload.reason ?? null } : null,
                user: u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim(), email: u.email } : { id: h.user, name: "", email: "" },
            };
        });
    }
}

export default new ApprovalService();
