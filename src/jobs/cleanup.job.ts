import idempotencyKeyRepository from '../repositories/idempotency-key.repository';
import fxQuoteRepository from '../repositories/fx-quote.repository';
import transactionLimitLockRepository from '../repositories/transaction-limit-lock.repository';
import logger from '../utils/logger.utils';
import notFoundCounter from '../utils/not-found-counter';
import { lt } from 'drizzle-orm';
import { exec } from '../repositories/utils';
import { appEvents } from '../db/schema';
import userActivityService from '../services/user-activity.service';

const EVENTS_KEPT_DAYS = 90;
let lastNotFoundReport = Date.now();

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Deletes rows Mongo used to expire with TTL indexes:
 *   - idempotency keys past their expiresAt
 *   - FX quotes older than a day
 *   - transaction-limit locks whose holder died over an hour ago
 *   - stored warnings and errors (app_events) older than 90 days
 *   - customer activity (user_activity) older than 90 days
 */
export async function runExpiredRecordCleanup(): Promise<void> {
    const now = Date.now();
    const [idempotencyKeys, fxQuotes, limitLocks, events, activity] = await Promise.all([
        idempotencyKeyRepository.deleteExpired(new Date(now)),
        fxQuoteRepository.deleteCreatedBefore(new Date(now - DAY_MS)),
        transactionLimitLockRepository.deleteExpired(new Date(now - HOUR_MS)),
        // Stored warnings and errors are kept 90 days
        exec().delete(appEvents).where(lt(appEvents.createdAt, new Date(now - EVENTS_KEPT_DAYS * DAY_MS))).returning({ id: appEvents.id }).then((rows) => rows.length),
        // What customers tried, also 90 days
        userActivityService.deleteOlderThan(new Date(now - EVENTS_KEPT_DAYS * DAY_MS)),
    ]);
    const removed = Number(idempotencyKeys) + Number(fxQuotes) + Number(limitLocks) + events + activity;
    logger.log(removed > 0 ? 'info' : 'debug', 'Expired records cleaned up', { idempotencyKeys, fxQuotes, limitLocks, events, activity });

    // Once a day: how many unknown pages were asked for (bots), in one line
    if (now - lastNotFoundReport >= DAY_MS) {
        lastNotFoundReport = now;
        notFoundCounter.report();
    }
}
