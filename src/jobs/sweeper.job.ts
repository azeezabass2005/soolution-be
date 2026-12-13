import transactionRepository from '../repositories/transaction.repository';
import treasuryService from "../services/treasury.service";
import walletTransactionRepository from '../repositories/wallet-transaction.repository';
import ghsConversionService from '../services/ghs-conversion.service';
import TransactionService from '../services/transaction.service';
import WalletService from '../services/wallet.service';
import {
    DETAIL_TYPE,
    TRANSACTION_STATUS,
    WALLET_TRANSACTION_TYPE,
    WALLET_TRANSACTION_STATUS,
} from '../common/constant';
import logger from '../utils/logger.utils';

const STALE_YC_AFTER_MS = 10 * 60 * 1000; // 10 min
const STALE_WITHDRAWAL_AFTER_MS = 15 * 60 * 1000; // 15 min
const STALE_GHS_AFTER_MS = 15 * 60 * 1000; // 15 min
const MAX_PER_RUN = 50;

const txService = new TransactionService();
const walletSvc = new WalletService();

/**
 * Find YellowCard payments stuck in PENDING / PROCESSING and ask YC for the
 * authoritative status, then sync. Refunds are handled by pollYellowCardStatus
 * via the existing refund path (which posts a balanced reversal journal).
 */
async function sweepStaleYC(): Promise<{ scanned: number; synced: number }> {
    const cutoff = new Date(Date.now() - STALE_YC_AFTER_MS);
    const stale = await transactionRepository.listStale(
        DETAIL_TYPE.YELLOWCARD as 'yellowcard',
        [TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.PROCESSING] as ('pending' | 'processing')[],
        cutoff,
        MAX_PER_RUN
    );

    let synced = 0;
    for (const tx of stale) {
        try {
            await txService.pollYellowCardStatus(tx.id);
            synced += 1;
        } catch (error) {
            logger.warn('Sweeper: YC poll failed', {
                transactionId: tx.id,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return { scanned: stale.length, synced };
}

/**
 * Find NGN withdrawals stuck in PROCESSING and check the payout with Fincra.
 * The verifier already syncs status and posts the balanced journal entries
 * (success → settle, failure → reverse).
 */
async function sweepStaleWithdrawals(): Promise<{ scanned: number; synced: number }> {
    const cutoff = new Date(Date.now() - STALE_WITHDRAWAL_AFTER_MS);
    const stale = await walletTransactionRepository.listStale(
        WALLET_TRANSACTION_TYPE.WITHDRAWAL as 'withdrawal',
        WALLET_TRANSACTION_STATUS.PROCESSING as 'processing',
        cutoff,
        MAX_PER_RUN
    );

    let synced = 0;
    for (const tx of stale) {
        try {
            await walletSvc.verifyAndUpdateTransfer(tx.user, tx.id);
            synced += 1;
        } catch (error) {
            logger.warn('Sweeper: withdrawal verify failed', {
                walletTxId: tx.id,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return { scanned: stale.length, synced };
}

/**
 * Find GHS payouts and payment-link payments stuck in PENDING / PROCESSING
 * and ask Fincra for the status, then sync through the same handlers the
 * webhook uses (so settle/refund/state-machine share one code path).
 */
async function sweepStaleGhs(): Promise<{ scanned: number; synced: number }> {
    const cutoff = new Date(Date.now() - STALE_GHS_AFTER_MS);
    const stale = await transactionRepository.listStale(
        DETAIL_TYPE.FINCRA as 'fincra',
        [TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.PROCESSING] as ('pending' | 'processing')[],
        cutoff,
        MAX_PER_RUN
    );

    let synced = 0;
    for (const tx of stale) {
        try {
            await txService.pollGhsStatus(tx.id);
            synced += 1;
        } catch (error) {
            logger.warn('Sweeper: GHS poll failed', {
                transactionId: tx.id,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return { scanned: stale.length, synced };
}

/** OGateway payouts and collections still in progress after a while: asked directly, in case a webhook went missing */
async function sweepStaleOGateway(): Promise<{ scanned: number; synced: number }> {
    const cutoff = new Date(Date.now() - STALE_GHS_AFTER_MS);
    const stale = await transactionRepository.listStale(
        DETAIL_TYPE.OGATEWAY as 'ogateway',
        [TRANSACTION_STATUS.PENDING, TRANSACTION_STATUS.PROCESSING] as ('pending' | 'processing')[],
        cutoff,
        MAX_PER_RUN
    );
    let synced = 0;
    for (const tx of stale) {
        try {
            await txService.pollOGatewayStatus(tx.id);
            synced += 1;
        } catch (error) {
            logger.warn('Sweeper: OGateway poll failed', { transactionId: tx.id, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return { scanned: stale.length, synced };
}

/** One-time GHS accounts that were never paid: closed well after they expire */
async function closeUnpaidGhsAccounts(): Promise<number> {
    try {
        return await txService.expireGhsAccountCollections();
    } catch (error) {
        logger.warn('Sweeper: closing unpaid GHS accounts failed', { error: error instanceof Error ? error.message : String(error) });
        return 0;
    }
}

/** Customers' Ghana account numbers: any payment Spotflow has that we didn't credit (a missed webhook) */
async function syncGhanaAccounts(): Promise<number> {
    try {
        return (await txService.syncGhanaAccountCredits()).credited;
    } catch (error) {
        logger.warn('Sweeper: Ghana account sync failed', { error: error instanceof Error ? error.message : String(error) });
        return 0;
    }
}

/** GHS receipts still to be converted to NGN at Fincra, retried and checked */
async function convertReceivedGhs(): Promise<number> {
    try {
        return (await ghsConversionService.processDue()).due;
    } catch (error) {
        logger.warn('Sweeper: GHS conversions failed', { error: error instanceof Error ? error.message : String(error) });
        return 0;
    }
}

/** Account numbers Fincra declined over a name mismatch: asked again with the BVN's own name */
async function retryDeclinedAccountNumbers(): Promise<{ scanned: number; ready: number }> {
    try {
        return await walletSvc.retryDeclinedAccountNumbers();
    } catch (error) {
        logger.warn('Sweeper: retrying declined account numbers failed', { error: error instanceof Error ? error.message : String(error) });
        return { scanned: 0, ready: 0 };
    }
}

/** Users verified before the BVN's name parts were kept: fill them in and set the profile name to the BVN's */
async function backfillBvnNames(): Promise<{ scanned: number; filled: number }> {
    try {
        return await (await import('../services/identity.service')).default.backfillBvnNames();
    } catch (error) {
        logger.warn('Sweeper: filling in BVN names failed', { error: error instanceof Error ? error.message : String(error) });
        return { scanned: 0, filled: 0 };
    }
}

/** Account numbers from before we kept when they were issued: the time from Fincra */
async function backfillDvaIssuedAt(): Promise<{ scanned: number; filled: number }> {
    try {
        return await walletSvc.backfillDvaIssuedAt();
    } catch (error) {
        logger.warn('Sweeper: filling in account number issue times failed', { error: error instanceof Error ? error.message : String(error) });
        return { scanned: 0, filled: 0 };
    }
}

export async function runStaleTransactionSweep(): Promise<void> {
    // Low provider balances alert the team (at most every 6 hours each)
    await treasuryService.checkLiquidity().catch((error) => logger.warn('Sweeper: liquidity check failed', { error: error instanceof Error ? error.message : String(error) }));
    // Today's USD rate, kept for figures shown in USD (once a day; an admin's change replaces it)
    await (await import('../services/usd-rates.service')).default.recordToday()
        .catch((error) => logger.warn('Sweeper: recording the USD rate failed', { error: error instanceof Error ? error.message : String(error) }));
    // Days before we recorded a rate get theirs (a few weeks at a time, once)
    await (await import('../services/usd-rates.service')).default.backfill()
        .catch((error) => logger.warn('Sweeper: filling in past USD rates failed', { error: error instanceof Error ? error.message : String(error) }));
    // Money movement: is a move due (volatile market, large send, batch, end of day)?
    await (await import('../services/money-movement.service')).default.run()
        .catch((error) => logger.warn('Sweeper: money movement check failed', { error: error instanceof Error ? error.message : String(error) }));
    // Payouts that waited for a provider's balance go out as soon as it's topped up
    await (await import('../services/approval.service')).default.retryWaitingForFunds()
        .catch((error) => logger.warn('Sweeper: retrying payouts waiting for funds failed', { error: error instanceof Error ? error.message : String(error) }));
    const [yc, withdrawals, ghs, ogateway, ghsAccountsClosed, ghsConversions, ghanaAccountsCredited, accountNumbers, bvnNames, accountIssueTimes] = await Promise.all([
        sweepStaleYC(),
        sweepStaleWithdrawals(),
        sweepStaleGhs(),
        sweepStaleOGateway(),
        closeUnpaidGhsAccounts(),
        convertReceivedGhs(),
        syncGhanaAccounts(),
        retryDeclinedAccountNumbers(),
        backfillBvnNames(),
        backfillDvaIssuedAt(),
    ]);
    // Only worth a line when it found something
    const found = [yc, withdrawals, ghs, ogateway].some((r: any) => (r?.scanned ?? 0) > 0) || Number(ghsAccountsClosed) > 0 || Number((ghsConversions as any)?.due ?? ghsConversions) > 0 || ghanaAccountsCredited > 0 || accountNumbers.scanned > 0 || bvnNames.scanned > 0 || accountIssueTimes.filled > 0;
    logger.log(found ? 'info' : 'debug', 'Sweep complete', { yc, withdrawals, ghs, ogateway, ghsAccountsClosed, ghsConversions, ghanaAccountsCredited, accountNumbers, bvnNames, accountIssueTimes });
}
