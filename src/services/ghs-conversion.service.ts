import fincraService, { FincraError } from "./fincra.service";
import fxConversionRepository, { type FxConversion } from "../repositories/fx-conversion.repository";
import walletRepository from "../repositories/wallet.repository";
import transactionRepository from "../repositories/transaction.repository";
import transactionDetailRepository from "../repositories/transaction-detail.repository";
import ledgerService from "./ledger.service";
import { withTransaction } from "../db/transaction";
import type { Executor } from "../db/client";
import { FINCRA_EXTRA_COLLECT_CURRENCIES, JOURNAL_DIRECTION, JOURNAL_SOURCE, SYSTEM_ACCOUNT_CODES, WEBHOOK_PROVIDER, fincraCashCode } from "../common/constant";

/** Currencies Fincra collects for us, each converted to naira once confirmed */
const COLLECTED = new Set<string>(["GHS", ...FINCRA_EXTRA_COLLECT_CURRENCIES]);
import NotificationService from "../utils/notification.utils";
import config from "../config/env.config";
import logger from "../utils/logger.utils";

const round2 = (n: number) => Math.round(n * 100) / 100;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Credited receipts this recent with no conversion are queued by the sweeper (older ones wait for an admin) */
const BACKFILL_WINDOW_MS = 3 * 24 * HOUR;
/** Left alone this long after the credit, so the normal path gets there first */
const BACKFILL_GRACE_MS = 3 * MINUTE;

/**
 * What Fincra settled to our GHS balance for a checkout: its amountReceived,
 * else the amount less its fee, else what was asked. That's what gets converted.
 */
export function settledGhsFromCheckout(checkout: any, askedGhs: number, providerFeePercent = 0): number {
    const paid = Number(checkout?.amount ?? checkout?.amountReceived ?? 0);
    const reportedReceived = Number(checkout?.amountReceived);
    const reportedFee = Number(checkout?.fee);
    if (reportedReceived > 0 && reportedReceived <= paid + 0.001) return reportedReceived;
    if (reportedFee > 0 && reportedFee < paid) return paid - reportedFee;
    // Fincra takes its fee (e.g. 2.3%) out of the cedis before they reach our balance,
    // so what can be converted is the amount less that fee, not the full amount paid
    if (providerFeePercent > 0 && providerFeePercent < 50) return Math.round(askedGhs * (1 - providerFeePercent / 100) * 100) / 100;
    return askedGhs;
}

/** NGN a GHS receipt was booked at: what the user was credited plus our fee */
const bookedNgnFor = (detail: { fromAmount?: unknown; feeAmount?: unknown }) =>
    round2((Number(detail.fromAmount) || 0) + (Number(detail.feeAmount) || 0));

/** Waits between attempts to start a conversion (Fincra may not have settled the GHS yet): about 2 days in all */
const RETRY_DELAYS_MIN = [2, 5, 15, 30, 60, 120, 240, 480, 720, 1440];
/** How often a started conversion is checked, and when to stop waiting for it */
const CHECK_EVERY_MIN = 2;
/** A conversion still unsettled this long after the receipt is handed to a person */
const GIVE_UP_CHECKING_MS = 4 * 24 * 60 * MINUTE;

/**
 * Every GHS payment-link receipt at Fincra is converted to NGN once it's
 * confirmed, so the cedis don't pile up while users' naira is paid from the
 * NGN balance. The user's wallet was credited already at the locked rate;
 * this only moves our own money between Fincra balances.
 *
 * Books, in NGN: the GHS cash comes off at the value it was booked at, NGN
 * cash goes up by what Fincra gives, and the difference is FX gain or loss.
 */
class GhsConversionService {
    private notifications = new NotificationService();

    get enabled(): boolean {
        return config.FINCRA_AUTO_CONVERT_GHS;
    }

    /** Queues the conversion for a receipt, in the same database transaction as the credit */
    async queueForReceipt(input: { transactionId: string; ghsAmount: number; bookedNgn: number; currency?: string; hold?: { walletId: string; ngn: number } }, tx: Executor): Promise<void> {
        if (!this.enabled || !(input.ghsAmount > 0)) return;
        // The naira credited can't be withdrawn, sent or exchanged until the cedis have
        // settled at Fincra and been converted (released when the conversion is booked)
        const hold = input.hold && input.hold.ngn > 0 ? { heldNgn: round2(input.hold.ngn), heldWalletId: input.hold.walletId } : {};
        const row = await fxConversionRepository.queue({
            ...hold,
            transactionId: input.transactionId,
            provider: WEBHOOK_PROVIDER.FINCRA,
            // GHS, or another currency Fincra collected (KES, XOF…): all converted to naira
            sourceCurrency: (input.currency || "GHS").toUpperCase(),
            destinationCurrency: "NGN",
            sourceAmount: round2(input.ghsAmount),
            bookedNgn: round2(input.bookedNgn),
        }, tx);
        if (row && input.hold && input.hold.ngn > 0) await walletRepository.hold(input.hold.walletId, round2(input.hold.ngn), tx);
    }

    /** Lets the receipt's naira leave the wallet (once) */
    private async releaseHold(conversion: FxConversion, tx: Executor): Promise<void> {
        if (!(Number(conversion.heldNgn) > 0) || !conversion.heldWalletId || conversion.holdReleasedAt) return;
        const claimed = await fxConversionRepository.markHoldReleased(conversion.id, tx);
        if (claimed) await walletRepository.release(conversion.heldWalletId, Number(conversion.heldNgn), tx);
    }

    /** Admin: let the naira be withdrawn without waiting for the conversion */
    async releaseHoldNow(transactionId: string): Promise<boolean> {
        const conversion = await fxConversionRepository.findByTransaction(transactionId);
        if (!conversion || !(Number(conversion.heldNgn) > 0) || conversion.holdReleasedAt) return false;
        await withTransaction((tx) => this.releaseHold(conversion, tx));
        return true;
    }

    /**
     * Starts a receipt's conversion now, in the background (the sweeper retries if this fails).
     * Fincra tells us a payment succeeded a little before the cedis reach our balance, so it
     * first watches the balance (every 20 seconds, up to 10 minutes) and converts as soon as
     * they land, instead of failing once and waiting for the sweeper.
     */
    kick(transactionId: string, wait = { everyMs: 20_000, forMs: 10 * MINUTE }): void {
        if (!this.enabled) return;
        Promise.resolve()
            .then(async () => {
                const conversion = await fxConversionRepository.findByTransaction(transactionId);
                if (!conversion) return;
                if (conversion.status === "pending") await this.waitForSettlement(conversion, wait);
                const fresh = await fxConversionRepository.findById(conversion.id);
                if (fresh) await this.process(fresh);
            })
            .catch((error) => logger.warn("GHS conversion: background start failed", { transactionId, error: error?.message }));
    }

    /** True once Fincra's balance in the currency covers (nearly all of) the amount; false on timeout or if it can't be read */
    private async waitForSettlement(conversion: FxConversion, wait: { everyMs: number; forMs: number }): Promise<boolean> {
        const wanted = round2(Number(conversion.sourceAmount));
        const until = Date.now() + wait.forMs;
        for (;;) {
            let available: number;
            try {
                const balance = (await fincraService.getBalances()).find((b) => b.currency === conversion.sourceCurrency);
                available = Number(balance?.available) || 0;
            } catch {
                return false;
            }
            if (available >= wanted * 0.9) return true;
            if (Date.now() + wait.everyMs > until) {
                logger.warn("GHS conversion: not settled at Fincra yet; the sweeper will retry", { conversionId: conversion.id, wanted, available });
                return false;
            }
            await new Promise((resolve) => setTimeout(resolve, wait.everyMs));
        }
    }

    /** The sweeper: start, retry or check every conversion that's due */
    async processDue(now = new Date()): Promise<{ due: number }> {
        if (!this.enabled) return { due: 0 };
        await this.queueMissed(now).catch((error) => logger.warn("GHS conversion: looking for missed receipts failed", { error: error?.message }));
        const due = await fxConversionRepository.listDue(25, now);
        for (const conversion of due) {
            try {
                await this.process(conversion, now);
            } catch (error: any) {
                logger.warn("GHS conversion: processing failed", { conversionId: conversion.id, error: error?.message });
            }
        }
        return { due: due.length };
    }

    /** Fincra's conversion.successful webhook */
    async handleWebhook(reference: string): Promise<boolean> {
        const conversion = await fxConversionRepository.findByProviderReference(reference);
        if (!conversion) return false;
        if (conversion.status === "processing") await this.check(conversion);
        return true;
    }

    async process(conversion: FxConversion, now = new Date()): Promise<void> {
        if (conversion.status === "pending") return this.start(conversion, now);
        if (conversion.status === "processing") return this.check(conversion, now);
    }

    private async start(conversion: FxConversion, now = new Date()): Promise<void> {
        const attempt = conversion.attempts + 1;
        const customerReference = `CNV-${conversion.transactionId.slice(0, 8)}-${conversion.id.slice(0, 8)}-${attempt}`;
        // A lease: if this attempt dies midway, it's picked up again in a few minutes
        const claimed = await fxConversionRepository.claimAttempt(conversion.id, conversion.attempts, {
            attempts: attempt,
            customerReference,
            nextAttemptAt: new Date(now.getTime() + 5 * MINUTE),
        });
        if (!claimed) return;
        try {
            const amount = await this.convertibleAmount(conversion);
            const started = await fincraService.convert({
                sourceCurrency: conversion.sourceCurrency,
                destinationCurrency: conversion.destinationCurrency,
                amount,
                customerReference,
            });
            await fxConversionRepository.update(conversion.id, {
                status: "processing",
                // What was really converted (the balance, when it was a little short), so the rate is per cedi converted
                sourceAmount: amount,
                providerReference: started.reference,
                quoteReference: started.quote.reference,
                lastError: null,
                nextAttemptAt: new Date(now.getTime() + CHECK_EVERY_MIN * MINUTE),
            });
            logger.info("GHS conversion started", { conversionId: conversion.id, transactionId: conversion.transactionId, ghs: conversion.sourceAmount, reference: started.reference });
            const current = await fxConversionRepository.findById(conversion.id);
            if (current) await this.check(current, now);
        } catch (error: any) {
            const message = error instanceof FincraError ? error.message : String(error?.message || error);
            if (attempt > RETRY_DELAYS_MIN.length) {
                await fxConversionRepository.update(conversion.id, { status: "failed", lastError: message.slice(0, 500) });
                logger.error("CRITICAL: GHS conversion gave up; convert it on the Fincra dashboard", { conversionId: conversion.id, transactionId: conversion.transactionId, error: message });
                this.alert(conversion, `Converting ${conversion.sourceCurrency} ${conversion.sourceAmount} to NGN kept failing (${message}). Please convert it on the Fincra dashboard.`);
                return;
            }
            const delay = RETRY_DELAYS_MIN[attempt - 1];
            await fxConversionRepository.update(conversion.id, { lastError: message.slice(0, 500), nextAttemptAt: new Date(now.getTime() + delay * MINUTE) });
            logger.warn("GHS conversion: attempt failed, will retry", { conversionId: conversion.id, attempt, retryInMinutes: delay, error: message });
        }
    }

    /**
     * How much to convert. Normally the settled amount; if Fincra's GHS balance
     * is a little short of it (a fee we didn't see), the balance, so the
     * conversion isn't refused over a few pesewas. Never more than was settled.
     */
    private async convertibleAmount(conversion: FxConversion): Promise<number> {
        const wanted = round2(Number(conversion.sourceAmount));
        try {
            const balance = (await fincraService.getBalances()).find((b) => b.currency === conversion.sourceCurrency);
            const available = round2(Number(balance?.available) || 0);
            if (available > 0 && available < wanted && available >= wanted * 0.9) {
                logger.warn("GHS conversion: balance a little short of the settled amount; converting the balance", { conversionId: conversion.id, wanted, available });
                return available;
            }
            if (available < wanted * 0.9) {
                throw new FincraError(`Fincra's ${conversion.sourceCurrency} balance is ${available}, short of the ${wanted} to convert (not settled yet?)`, 409, balance);
            }
        } catch (error) {
            if (error instanceof FincraError && error.status === 409) throw error;
            // Balance unreadable: try the full amount and let Fincra decide
        }
        return wanted;
    }

    /**
     * The safety net: a credited Fincra GHS receipt from the last few days with
     * no conversion (the queue step was missed) gets one now.
     */
    async queueMissed(now = new Date()): Promise<number> {
        if (!this.enabled) return 0;
        const missed = await transactionRepository.listFincraGhsReceiptsWithoutConversion(
            new Date(now.getTime() - BACKFILL_WINDOW_MS),
            new Date(now.getTime() - BACKFILL_GRACE_MS),
        );
        let queued = 0;
        for (const transaction of missed) {
            if (await this.queueCredited(transaction.id)) {
                queued += 1;
                logger.warn("GHS conversion: queued a credited receipt that had none", { transactionId: transaction.id, reference: transaction.reference });
            }
        }
        return queued;
    }

    /** Queues a conversion for a credited GHS receipt that has none; false if it can't */
    private async queueCredited(transactionId: string): Promise<boolean> {
        const transaction = await transactionRepository.findById(transactionId);
        if (!transaction || transaction.status !== "completed" || !COLLECTED.has(transaction.fromCurrency)) return false;
        const detail = await transactionDetailRepository.findByTransactionId(transactionId);
        if (!detail) return false;
        const ghsAmount = round2(settledGhsFromCheckout(detail.providerPayload, Number(transaction.amount), Number(detail.providerFeePercent) || 0));
        if (!(ghsAmount > 0)) return false;
        const row = await fxConversionRepository.queue({
            transactionId,
            provider: WEBHOOK_PROVIDER.FINCRA,
            sourceCurrency: transaction.fromCurrency,
            destinationCurrency: "NGN",
            sourceAmount: ghsAmount,
            bookedNgn: bookedNgnFor(detail),
        });
        return !!row;
    }

    /**
     * Admin: convert this receipt now. Queues it if it never was, puts a failed
     * one back in line (with fresh retries), or checks a started one at Fincra.
     */
    async convertNow(transactionId: string): Promise<FxConversion | undefined> {
        let conversion = await fxConversionRepository.findByTransaction(transactionId);
        if (!conversion) {
            if (!(await this.queueCredited(transactionId))) {
                throw new Error("Only a credited Fincra receipt (GHS, KES, XOF…) can be converted here");
            }
            conversion = await fxConversionRepository.findByTransaction(transactionId);
        } else if (conversion.status === "failed") {
            await fxConversionRepository.updateIfStatus(conversion.id, "failed", { status: "pending", attempts: 0, providerReference: null, nextAttemptAt: new Date() });
            conversion = await fxConversionRepository.findById(conversion.id);
        } else if (conversion.status === "pending") {
            await fxConversionRepository.update(conversion.id, { nextAttemptAt: new Date() });
            conversion = await fxConversionRepository.findById(conversion.id);
        }
        if (conversion && (conversion.status === "pending" || conversion.status === "processing")) await this.process(conversion);
        return fxConversionRepository.findByTransaction(transactionId);
    }

    /** Asks Fincra how a started conversion went, and books it when it's done */
    private async check(conversion: FxConversion, now = new Date()): Promise<void> {
        if (!conversion.providerReference) return;
        let result: Awaited<ReturnType<typeof fincraService.getConversion>>;
        try {
            result = await fincraService.getConversion(conversion.providerReference);
        } catch (error: any) {
            if (!(error instanceof FincraError && error.status === 404)) throw error;
            result = null; // not visible yet
        }
        const status = String(result?.status || "").toLowerCase();

        if (status === "successful" || status === "success" || status === "completed") {
            const received = round2(Number(result?.amountReceived));
            if (!(received > 0)) {
                logger.error("GHS conversion reported done without an amount", { conversionId: conversion.id, result });
                return;
            }
            const charged = Number(result?.amountCharged) || Number(conversion.sourceAmount);
            const rate = charged > 0 ? Math.round((received / charged) * 1_000_000) / 1_000_000 : undefined;
            await this.book(conversion, received, rate);
            return;
        }

        if (status === "failed" || status === "cancelled" || status === "declined" || status === "reversed") {
            // Start again with a new reference (the GHS is still in the balance)
            const tooMany = conversion.attempts > RETRY_DELAYS_MIN.length;
            await fxConversionRepository.updateIfStatus(conversion.id, "processing", {
                status: tooMany ? "failed" : "pending",
                providerReference: null,
                lastError: `Fincra ${status}${result?.message ? `: ${result.message}` : ""}`.slice(0, 500),
                nextAttemptAt: new Date(now.getTime() + (RETRY_DELAYS_MIN[Math.min(conversion.attempts, RETRY_DELAYS_MIN.length) - 1] ?? 5) * MINUTE),
            });
            if (tooMany) this.alert(conversion, `Fincra kept refusing to convert ${conversion.sourceCurrency} ${conversion.sourceAmount} to NGN. Please convert it on the Fincra dashboard.`);
            return;
        }

        // Still going: look again shortly, but not for ever
        const startedAt = new Date(conversion.createdAt).getTime();
        if (now.getTime() - startedAt > GIVE_UP_CHECKING_MS) {
            await fxConversionRepository.updateIfStatus(conversion.id, "processing", { status: "failed", lastError: `Still ${status || "unknown"} at Fincra after 4 days` });
            this.alert(conversion, `A ${conversion.sourceCurrency} → NGN conversion (${conversion.providerReference}) has been pending at Fincra for 4 days. Please check it on the Fincra dashboard.`);
            return;
        }
        await fxConversionRepository.update(conversion.id, { nextAttemptAt: new Date(now.getTime() + CHECK_EVERY_MIN * MINUTE) });
    }

    /** Marks it done and books it, once */
    private async book(conversion: FxConversion, receivedNgn: number, rate?: number): Promise<void> {
        const booked = round2(Number(conversion.bookedNgn));
        const difference = round2(receivedNgn - booked);
        await withTransaction(async (tx) => {
            const claimed = await fxConversionRepository.updateIfStatus(conversion.id, "processing", {
                status: "successful",
                amountReceived: receivedNgn,
                ...(rate !== undefined ? { rate } : {}),
                completedAt: new Date(),
                lastError: null,
            }, tx);
            if (!claimed) return;
            await this.releaseHold(conversion, tx);
            const legs = [
                { accountCode: fincraCashCode("NGN"), direction: JOURNAL_DIRECTION.DEBIT, amount: receivedNgn },
                { accountCode: fincraCashCode(conversion.sourceCurrency), direction: JOURNAL_DIRECTION.CREDIT, amount: booked },
            ];
            if (difference > 0) legs.push({ accountCode: SYSTEM_ACCOUNT_CODES.FX_CONVERSION_NGN, direction: JOURNAL_DIRECTION.CREDIT, amount: difference });
            if (difference < 0) legs.push({ accountCode: SYSTEM_ACCOUNT_CODES.FX_CONVERSION_NGN, direction: JOURNAL_DIRECTION.DEBIT, amount: -difference });
            await ledgerService.post({
                legs,
                source: JOURNAL_SOURCE.FX_CONVERSION,
                reference: conversion.customerReference || conversion.id,
                description: `${conversion.sourceCurrency} ${conversion.sourceAmount} converted to ₦${receivedNgn.toLocaleString("en-US")} at Fincra`,
                externalRef: { provider: WEBHOOK_PROVIDER.FINCRA, id: `conversion:${conversion.providerReference}` },
                metadata: { conversionId: conversion.id, transactionId: conversion.transactionId, ghs: conversion.sourceAmount, booked, received: receivedNgn, rate },
                tx,
            });
        });
        logger.info("GHS conversion booked", { conversionId: conversion.id, ghs: conversion.sourceAmount, receivedNgn, booked, difference });
    }

    private alert(conversion: FxConversion, message: string) {
        Promise.resolve().then(() => this.notifications.notifyAdmins(config.ADMIN_EMAILS, {
            title: `${conversion.sourceCurrency} conversion needs attention`,
            type: "conversion.alert",
            permission: "technical",
            actionUrl: `${config.FRONTEND_URL}/dashboard/admin/conversions`,
            message: `${message} (transaction ${conversion.transactionId})`,
        } as any, config.ADMIN_PHONE_NUMBERS)).catch(() => undefined);
    }
}

export default new GhsConversionService();
