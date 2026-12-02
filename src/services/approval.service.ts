import payoutHoldsService, { type PayoutHold } from "./payout-holds.service";
import walletSendService from "./wallet-send.service";
import identityService from "./identity.service";
import transactionRepository from "../repositories/transaction.repository";
import transactionDetailRepository from "../repositories/transaction-detail.repository";
import userRepository from "../repositories/user.repository";
import { SYSTEM_ACCOUNT_CODES, TRANSACTION_STATUS, WEBHOOK_PROVIDER, fincraPayoutInflightCode, ogPaymentInflightCode } from "../common/constant";
import type { TransactionStatus } from "../types/enums";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import providerHealthService from "./provider-health.service";
import logger from "../utils/logger.utils";

const gone = () => errorResponseMessage.createError(409, "Someone has already decided this one, or it no longer exists.", ErrorSeverity.LOW);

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
        logger.info("Admin approved a held payout", { holdId, adminId, kind: hold.kind, reference: hold.reference });
        const waitingForFunds = hold.payload?.waitingFor === "liquidity";
        try {
            await this.send(hold);
            // Still too little at the provider: the payout went back to waiting (nothing failed, nothing refunded)
            if (waitingForFunds && hold.transactionId && (await payoutHoldsService.openForTransaction(hold.transactionId))?.status === "pending") {
                return { id: hold.id, outcome: "waiting" as const, message: "The provider's balance is still too low. It stays waiting and goes out once it's topped up." };
            }
            await payoutHoldsService.finish(hold.id, "approved");
            // A payout that was only waiting for funds doesn't need an "approved" message: the customer hears when it lands
            if (!waitingForFunds) await payoutHoldsService.tellUser(hold, "approved");
            return { id: hold.id, outcome: "approved" as const, message: waitingForFunds ? "Sent." : "Approved and sent." };
        } catch (error: any) {
            // The payout code already refunded the wallet when the provider refused
            const reason = error?.message || "The provider refused it";
            await payoutHoldsService.finish(hold.id, "failed", reason);
            // The user hears it failed (with the reason) from the notifier, once
            logger.error("Approved payout failed at the provider; refunded", { holdId, reference: hold.reference, error: error?.message });
            return { id: hold.id, outcome: "failed" as const, message: `Approved, but it couldn't be sent: ${reason}. The money went back to the customer's wallet.` };
        }
    }

    private async send(hold: PayoutHold) {
        const { transactions, wallets } = await this.services();
        const ctx = hold.payload.ctx;
        if (hold.kind === "withdrawal") {
            await wallets.sendWithdrawalPayout({ id: hold.walletTransactionId! }, ctx);
            return;
        }
        // Back to pending, so the payout code moves it on exactly as it would have at once
        const released = await transactionRepository.updateIfStatus(hold.transactionId!, TRANSACTION_STATUS.AWAITING_APPROVAL as TransactionStatus, { status: TRANSACTION_STATUS.PENDING as TransactionStatus });
        if (!released) throw new Error("The transaction isn't waiting for approval any more");
        const transaction = await transactionRepository.findById(hold.transactionId!);
        const details = await transactionDetailRepository.findByTransactionId(hold.transactionId!);
        if (hold.kind === "yellowcard_send") {
            const kycPerson = await identityService.yellowCardPerson(hold.user);
            // A retry after a low balance: YellowCard gets a fresh reference (the refused one may not be reusable)
            if (hold.payload?.waitingFor === "liquidity") {
                const base = String(hold.payload.baseSequenceId ?? ctx.sequenceId).replace(/-r[0-9a-z]+$/, "");
                ctx.sequenceId = `${base}-r${Date.now().toString(36)}`;
                await transactionDetailRepository.updateByTransactionId(hold.transactionId!, { ycSequenceId: ctx.sequenceId });
            }
            await transactions.submitYellowCardSend(ctx, kycPerson, transaction, details);
        } else if (hold.kind === "ogateway_send") {
            // Each try gets its own reference at OGateway (submitOGatewayPayout sets it)
            await transactions.submitOGatewayPayout(ctx, transaction, details);
        } else {
            await transactions.submitGhsPayout(ctx, transaction, details);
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
        for (const hold of holds) {
            try {
                // The system retries as "nobody" (all zeros); an admin pressing Retry is recorded as them
                const result = await this.approve(hold.id, by === "system" ? "00000000-0000-0000-0000-000000000000" : by);
                if (result.outcome === "approved") {
                    sent += 1;
                    // The provider has funds again: new payments go back to it
                    const provider = hold.payload?.provider === "fincra" ? "fincra" : hold.payload?.provider === "ogateway" ? "ogateway" : "yellowcard";
                    if (hold.currency) providerHealthService.clear(provider, "send", hold.currency);
                }
                else if (result.outcome === "waiting") { waiting += 1; break; } // still short: the rest will be too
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
        const hold = await payoutHoldsService.claim(holdId, adminId);
        if (!hold) throw gone();
        logger.info("Admin rejected a held payout", { holdId, adminId, kind: hold.kind, reference: hold.reference, reason });

        if (hold.kind === "withdrawal") {
            const { wallets } = await this.services();
            await wallets.processWithdrawalFailure("", hold.reference, `Rejected: ${reason}`);
        } else {
            await transactionRepository.updateIfStatus(hold.transactionId!, TRANSACTION_STATUS.AWAITING_APPROVAL as TransactionStatus, {
                status: TRANSACTION_STATUS.FAILED as TransactionStatus, failedAt: new Date(), cancelReason: reason,
            } as any);
            await transactionDetailRepository.updateByTransactionId(hold.transactionId!, hold.kind === "yellowcard_send" ? { ycStatus: "failed" } as any : { providerStatus: "failed" });
            await walletSendService.refund(hold.walletTransactionId!, `Rejected: ${reason}`, hold.kind === "yellowcard_send"
                ? { feeAmount: Number(hold.payload.ctx?.feeAmount) || 0, providerAccountCode: SYSTEM_ACCOUNT_CODES.YC_FLOAT_NGN, externalRef: { provider: WEBHOOK_PROVIDER.YELLOWCARD, id: hold.reference } }
                : hold.kind === "ogateway_send"
                ? { providerAccountCode: ogPaymentInflightCode(String(hold.payload.ctx?.currency || hold.currency)), externalRef: { provider: WEBHOOK_PROVIDER.OGATEWAY, id: hold.reference } }
                // A Fincra payout's own currency (older holds are all GHS)
                : { providerAccountCode: fincraPayoutInflightCode(String(hold.payload.ctx?.currency || "GHS")), externalRef: { provider: WEBHOOK_PROVIDER.FINCRA, id: hold.reference } });
        }
        await payoutHoldsService.finish(hold.id, "rejected", reason);
        // The user hears it was rejected (with the reason) from the notifier, once
        return { id: hold.id, outcome: "rejected" as const, message: "Rejected. The money went back to the customer's wallet." };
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
                waitingForFunds: h.payload?.waitingFor === "liquidity" ? { provider: h.payload.provider ?? "yellowcard", reason: h.payload.reason ?? null } : null,
                user: u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim(), email: u.email } : { id: h.user, name: "", email: "" },
            };
        });
    }
}

export default new ApprovalService();
