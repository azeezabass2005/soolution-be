import crypto from "crypto";
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import z from "zod";
import { transactionDetails, transactions, treasuryDays, treasuryExpenses, treasuryMoveItems, treasuryMoves, users } from "../db/schema";
import { exec, isUuid } from "../repositories/utils";
import { lockKey, withTransaction } from "../db/transaction";
import { isUniqueViolation } from "../db/errors";
import type { Executor } from "../db/client";
import platformSettingsService from "./platform-settings.service";
import usdRatesService, { lagosDay } from "./usd-rates.service";
import fincraService, { FincraError } from "./fincra.service";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import logger from "../utils/logger.utils";

/**
 * Money moved between our provider accounts, or out to our bank (see
 * MONEY-MOVEMENT.md at the repository root). Every figure is worked out here:
 * the admin app shows what preview() returns and never does the maths itself.
 */

export type MoveFlow = "ghs_ngn" | "usd_ngn" | "ngn_usd" | "ngn_bank";
export type MovePurpose = "float" | "user_funds" | "own_money";
export type MoveStatus = "recorded" | "awaiting_approval" | "processing" | "failed" | "rejected" | "voided";
type Covers = "ghana_account_receives" | "yellowcard_receives" | "yellowcard_sends";

export interface FlowSpec {
    source: string;
    destination: string;
    /** The rates asked for, as the market quotes them */
    rates: Array<"usdtLocal" | "usdtNgn">;
    /** Which transactions it can cover */
    covers: Covers | null;
    purposes: MovePurpose[];
}

export const FLOWS: Record<MoveFlow, FlowSpec> = {
    ghs_ngn: { source: "GHS", destination: "NGN", rates: ["usdtLocal", "usdtNgn"], covers: "ghana_account_receives", purposes: ["user_funds", "float"] },
    usd_ngn: { source: "USD", destination: "NGN", rates: ["usdtNgn"], covers: "yellowcard_receives", purposes: ["user_funds", "float"] },
    ngn_usd: { source: "NGN", destination: "USD", rates: ["usdtNgn"], covers: "yellowcard_sends", purposes: ["user_funds", "float"] },
    ngn_bank: { source: "NGN", destination: "NGN", rates: [], covers: null, purposes: ["own_money"] },
};

/** Statuses whose transactions stay covered (the others free them) */
const HOLDS_ITEMS: MoveStatus[] = ["recorded", "awaiting_approval", "processing"];
/** Statuses that count in profit and in what's been withdrawn */
const COUNTS: MoveStatus[] = ["recorded"];
/** Withdrawals to our bank that have left or may leave Fincra */
const WITHDRAWN: MoveStatus[] = ["recorded", "processing", "awaiting_approval"];

/** Warn when what landed is this far from what the rates say (it's still allowed: providers deduct along the way) */
const LANDED_WARN_PERCENT = 1;
/** Warn when the amount sent is this far from the transactions' total */
const SELECTED_WARN_PERCENT = 5;
const MAX_TRANSACTIONS = 500;
const MAX_AMOUNT = 1e12;
/** Sensible bounds, so a rate typed the wrong way round (or with a slip) is caught */
const RATE_BOUNDS = { usdtNgn: [100, 100_000], usdtLocal: [1, 1_000] } as const;

const r2 = (n: number) => Math.round(n * 100) / 100;
const r6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isRealDay = (day: string) => DAY.test(day) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;

const badRequest = (message: string, details?: Record<string, unknown>) => errorResponseMessage.createError(400, message, ErrorSeverity.LOW, details);
const conflict = (message: string, details?: Record<string, unknown>) => errorResponseMessage.createError(409, message, ErrorSeverity.LOW, details);
const notFound = () => errorResponseMessage.resourceNotFound("Move");
const superAdminOnly = (what: string) => errorResponseMessage.createError(403, `Only a super admin can ${what}`, ErrorSeverity.LOW);

const splitName = (full: string) => {
    const parts = (full || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return { firstName: parts[0] || "SolutionPay", lastName: parts[0] || "SolutionPay" };
    return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
};

export interface Actor {
    id: string;
    superAdmin: boolean;
}

/** What the admin typed, as numbers (NaN when missing) */
export interface MoveInput {
    flow: MoveFlow;
    purpose: MovePurpose;
    occurredOn: string;
    amountSent: number;
    amountLanded: number;
    usdtLocal: number;
    usdtNgn: number;
    chargesNgn: number;
    transactionIds: string[];
    note: string;
}

/** A transaction a move can cover, with what it comes to in the move's source currency */
export interface Coverable {
    transactionId: string;
    reference: string;
    at: Date;
    userId: string;
    kind: "send" | "receive";
    /** In the transaction's own currency */
    amount: number;
    currency: string;
    /** YellowCard: naira per unit it was priced at, and the naira per USD that went through */
    providerRate: number | null;
    usdRate: number | null;
    /** The USD rate is the day's recorded one, not the one it was priced at (older transactions) */
    usdRateEstimated: boolean;
    /** In the move's source currency (cedis, or USD) */
    sourceAmount: number;
}

export interface MoveFigures {
    /** Naira per unit of the money moved (cedi or USD); null for our bank */
    ngnPerUnit: number | null;
    /** What should have landed at the rates, after the charges */
    expectedLanded: number | null;
    /** Landed − expected */
    difference: number | null;
    differencePercent: number | null;
    /** The transactions' total in cedis (GHS → NGN) or USD (the YellowCard flows) */
    selectedTotal: number;
    /** What moved (sent, or for NGN → USD what landed) − the transactions' total */
    selectedDifference: number | null;
    items: Array<Coverable & { unitRateNgn: number }>;
    errors: Array<{ field: string; message: string }>;
    warnings: string[];
}

/**
 * The figures for a move from what was typed and the transactions it covers.
 * Pure: the same numbers whether previewed or saved.
 */
export function computeMove(input: MoveInput, items: Coverable[]): MoveFigures {
    const spec = FLOWS[input.flow];
    const errors: MoveFigures["errors"] = [];
    const warnings: string[] = [];
    const positive = (field: keyof MoveInput, label: string) => {
        const v = input[field] as number;
        if (!Number.isFinite(v) || v <= 0) errors.push({ field, message: `Enter the ${label}` });
        else if (v > MAX_AMOUNT) errors.push({ field, message: `The ${label} is too large` });
    };
    positive("amountSent", "amount sent");
    positive("amountLanded", "amount that landed");
    if (!Number.isFinite(input.chargesNgn) || input.chargesNgn < 0) errors.push({ field: "chargesNgn", message: "Enter the charges in naira (0 if none)" });
    for (const rate of spec.rates) {
        const v = input[rate];
        const [min, max] = RATE_BOUNDS[rate];
        const label = rate === "usdtNgn" ? "naira per USDT" : "cedis per USDT";
        if (!Number.isFinite(v) || v <= 0) errors.push({ field: rate, message: `Enter the rate: ${label}` });
        else if (v < min || v > max) errors.push({ field: rate, message: `That rate doesn't look right: ${label} is usually between ${min.toLocaleString()} and ${max.toLocaleString()}` });
    }
    if (!spec.purposes.includes(input.purpose)) errors.push({ field: "purpose", message: "Pick what the money is for" });
    if (input.purpose === "user_funds" && !input.transactionIds.length) errors.push({ field: "transactionIds", message: "Pick the transactions this money is for" });
    if (input.purpose !== "user_funds" && input.transactionIds.length) errors.push({ field: "transactionIds", message: "Float and our own money aren't tied to transactions" });
    if (input.transactionIds.length > MAX_TRANSACTIONS) errors.push({ field: "transactionIds", message: `Up to ${MAX_TRANSACTIONS} transactions in one move` });
    if (input.flow === "ngn_bank" && Number.isFinite(input.amountLanded) && Number.isFinite(input.amountSent) && input.amountLanded > input.amountSent) {
        errors.push({ field: "amountLanded", message: "More can't land in our bank than left Fincra" });
    }

    const ratesOk = spec.rates.every((r) => Number.isFinite(input[r]) && input[r] > 0);
    const ngnPerUnit = !ratesOk || input.flow === "ngn_bank" ? null
        : input.flow === "ghs_ngn" ? r6(input.usdtNgn / input.usdtLocal) : r6(input.usdtNgn);

    const sent = input.amountSent, charges = Number.isFinite(input.chargesNgn) ? input.chargesNgn : 0;
    let expectedLanded: number | null = null;
    if (Number.isFinite(sent) && sent > 0 && (ratesOk || input.flow === "ngn_bank")) {
        if (input.flow === "ghs_ngn") expectedLanded = r2((sent / input.usdtLocal) * input.usdtNgn - charges);
        else if (input.flow === "usd_ngn") expectedLanded = r2(sent * input.usdtNgn - charges);
        else if (input.flow === "ngn_usd") expectedLanded = r2((sent - charges) / input.usdtNgn);
        else expectedLanded = r2(sent - charges);
        if (expectedLanded <= 0) {
            errors.push({ field: "chargesNgn", message: "The charges are more than the money moved" });
            expectedLanded = null;
        }
    }
    const landed = input.amountLanded;
    const difference = expectedLanded !== null && Number.isFinite(landed) && landed > 0 ? r2(landed - expectedLanded) : null;
    const differencePercent = difference !== null && expectedLanded ? r2((difference / expectedLanded) * 100) : null;
    if (differencePercent !== null && Math.abs(differencePercent) > LANDED_WARN_PERCENT) {
        warnings.push(`What landed is ${Math.abs(differencePercent)}% ${difference! < 0 ? "less" : "more"} than the rates and charges say. Check the amounts, rates and charges.`);
    }

    const priced = items.map((item) => ({
        ...item,
        // Its cost (send) or worth (receive) per unit on this move
        unitRateNgn: ngnPerUnit === null ? 0
            : input.flow === "ghs_ngn" ? ngnPerUnit
            : item.providerRate && item.usdRate ? r6((item.providerRate * ngnPerUnit) / item.usdRate) : 0,
    }));
    // The transactions' total is in cedis or USD: compared with what was sent (cedis, USD), or for
    // naira → USD with the USD that landed
    const selectedTotal = r2(items.reduce((s, i) => s + i.sourceAmount, 0));
    const against = input.flow === "ngn_usd" ? landed : sent;
    const selectedDifference = input.purpose === "user_funds" && items.length && Number.isFinite(against) && against > 0 ? r2(against - selectedTotal) : null;
    if (selectedDifference !== null && selectedTotal > 0 && Math.abs(selectedDifference / selectedTotal) * 100 > SELECTED_WARN_PERCENT) {
        const what = input.flow === "ngn_usd" ? "The USD that landed" : "The amount sent";
        warnings.push(`${what} is ${Math.abs(r2((selectedDifference / selectedTotal) * 100))}% ${selectedDifference < 0 ? "below" : "above"} the transactions' total.`);
    }
    if (items.some((i) => i.usdRateEstimated)) {
        warnings.push("Some older transactions didn't record the USD rate they were priced at; the day's recorded rate is used for them.");
    }
    return { ngnPerUnit, expectedLanded, difference, differencePercent, selectedTotal, selectedDifference, items: priced, errors, warnings };
}

const numberField = z.preprocess((v) => (v === "" || v === null || v === undefined ? undefined : typeof v === "string" ? Number(v.replace(/,/g, "")) : v), z.number().optional());

const ZMove = z.object({
    flow: z.enum(["ghs_ngn", "usd_ngn", "ngn_usd", "ngn_bank"], { errorMap: () => ({ message: "Pick the flow" }) }),
    purpose: z.enum(["float", "user_funds", "own_money"], { errorMap: () => ({ message: "Pick what the money is for" }) }),
    occurredOn: z.string({ required_error: "Pick the day the money moved" }).trim(),
    amountSent: numberField,
    amountLanded: numberField,
    usdtLocal: numberField,
    usdtNgn: numberField,
    chargesNgn: numberField,
    transactionIds: z.array(z.string()).max(MAX_TRANSACTIONS * 2).optional(),
    note: z.string().trim().max(500, "Keep the note under 500 characters").optional(),
});

const toInput = (body: unknown): MoveInput => {
    const parsed = ZMove.safeParse(body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues[0].message);
    const d = parsed.data;
    const ids = [...new Set((d.transactionIds ?? []).filter((id) => isUuid(id)))];
    return {
        flow: d.flow,
        purpose: d.purpose,
        occurredOn: d.occurredOn,
        amountSent: num(d.amountSent),
        amountLanded: num(d.amountLanded),
        usdtLocal: num(d.usdtLocal),
        usdtNgn: num(d.usdtNgn),
        chargesNgn: d.chargesNgn === undefined ? 0 : num(d.chargesNgn),
        transactionIds: ids,
        note: d.note ?? "",
    };
};

class TreasuryMovesService {
    private availableCache: { at: number; value: Awaited<ReturnType<TreasuryMovesService["computeAvailable"]>> } | null = null;

    // ─────────────── Transactions a move can cover ───────────────

    /** The transactions a flow covers, still uncovered (oldest first) */
    async coverable(flow: MoveFlow, filter: { from?: string; to?: string; search?: string; ids?: string[]; includeCovered?: boolean } = {}): Promise<Coverable[]> {
        const spec = FLOWS[flow];
        if (!spec?.covers) return [];
        const t = transactions, d = transactionDetails;
        const kind = spec.covers;
        const where = and(
            eq(t.status, "completed" as any),
            kind === "ghana_account_receives"
                ? and(eq(t.detailType, "spotflow" as any), eq(t.fromCurrency, "GHS"), eq(t.currency, "NGN"))
                : kind === "yellowcard_receives"
                    ? and(eq(t.detailType, "yellowcard" as any), eq(t.currency, "NGN"), ne(t.fromCurrency, "NGN"))
                    : and(eq(t.detailType, "yellowcard" as any), eq(t.fromCurrency, "NGN"), ne(t.currency, "NGN")),
            // YellowCard records only (not the bank-transfer kind the same detail type can carry)
            kind === "ghana_account_receives" ? undefined : or(isNull(d.type), eq(d.type, "yellowcard" as any)),
            filter.ids ? inArray(t.id, filter.ids) : undefined,
            filter.from && DAY.test(filter.from) ? gte(t.createdAt, new Date(`${filter.from}T00:00:00+01:00`)) : undefined,
            filter.to && DAY.test(filter.to) ? lte(t.createdAt, new Date(`${filter.to}T23:59:59.999+01:00`)) : undefined,
            filter.search ? or(ilike(t.reference, `%${filter.search.replace(/[%_]/g, "")}%`), ilike(sql`concat(${users.firstName}, ' ', ${users.lastName})`, `%${filter.search.replace(/[%_]/g, "")}%`)) : undefined,
            filter.includeCovered ? undefined : sql`not exists (select 1 from ${treasuryMoveItems} i where i.transaction_id = ${t.id})`,
        );
        const rows = await exec()
            .select({ t: { id: t.id, reference: t.reference, createdAt: t.createdAt, user: t.user, amount: t.amount, currency: t.currency, fromCurrency: t.fromCurrency }, providerRate: d.providerRate, providerUsdRate: d.providerUsdRate })
            .from(t)
            .leftJoin(d, eq(d.transactionId, t.id))
            .leftJoin(users, eq(users.id, t.user))
            .where(where)
            .orderBy(asc(t.createdAt))
            .limit(filter.ids ? MAX_TRANSACTIONS * 2 : 1000);
        const rateOf = kind === "ghana_account_receives" ? null : await usdRatesService.rateOf();
        const out: Coverable[] = [];
        for (const { t: row, providerRate, providerUsdRate } of rows) {
            const amount = Number(row.amount) || 0;
            const isSend = kind === "yellowcard_sends";
            const currency = isSend ? row.currency : row.fromCurrency;
            if (kind === "ghana_account_receives") {
                out.push({ transactionId: row.id, reference: row.reference, at: row.createdAt, userId: String(row.user), kind: "receive", amount, currency, providerRate: null, usdRate: null, usdRateEstimated: false, sourceAmount: r2(amount) });
                continue;
            }
            const unit = Number(providerRate) || 0;
            const stored = Number(providerUsdRate) || 0;
            const usdRate = stored > 0 ? stored : rateOf!(row.createdAt);
            // Without the rate it was priced at, its USD can't be known: left out
            if (!(unit > 0) || !(usdRate > 0)) continue;
            out.push({
                transactionId: row.id, reference: row.reference, at: row.createdAt, userId: String(row.user), kind: isSend ? "send" : "receive",
                amount, currency, providerRate: unit, usdRate, usdRateEstimated: !(stored > 0),
                sourceAmount: r6((amount * unit) / usdRate),
            });
        }
        return out;
    }

    /** The picker's list: uncovered transactions with names */
    async candidates(flow: MoveFlow, filter: { from?: string; to?: string; search?: string }) {
        if (!FLOWS[flow]) throw badRequest("Pick the flow");
        const list = await this.coverable(flow, filter);
        const names = await this.names(list.map((c) => c.userId));
        return { transactions: list.map((c) => ({ ...c, sourceAmount: r2(c.sourceAmount), userName: names.get(c.userId) ?? "" })), limited: list.length >= 1000 };
    }

    /** The picked transactions, checked: each must be one this flow covers and not covered already */
    private async picked(input: MoveInput): Promise<{ items: Coverable[]; problems: string[] }> {
        if (!input.transactionIds.length || !FLOWS[input.flow].covers) return { items: [], problems: [] };
        const found = await this.coverable(input.flow, { ids: input.transactionIds, includeCovered: true });
        const byId = new Map(found.map((c) => [c.transactionId, c]));
        const covered = await exec().select({ transactionId: treasuryMoveItems.transactionId }).from(treasuryMoveItems).where(inArray(treasuryMoveItems.transactionId, input.transactionIds));
        const coveredIds = new Set(covered.map((c) => c.transactionId));
        const problems: string[] = [];
        const unknown = input.transactionIds.filter((id) => !byId.has(id));
        if (unknown.length) problems.push(`${unknown.length} of the picked transactions can't be covered by this flow (not completed, or no rate recorded).`);
        const already = found.filter((c) => coveredIds.has(c.transactionId));
        if (already.length) problems.push(`Already covered by another move: ${already.slice(0, 5).map((c) => c.reference).join(", ")}${already.length > 5 ? ` and ${already.length - 5} more` : ""}.`);
        return { items: found.filter((c) => !coveredIds.has(c.transactionId)), problems };
    }

    // ─────────────── Preview and record ───────────────

    private dayProblem(day: string): string | null {
        if (!isRealDay(day)) return "Pick the day the money moved";
        if (day > lagosDay()) return "The day can't be in the future";
        if (day < "2024-01-01") return "That day is too far back";
        return null;
    }

    /** The figures for what's been typed so far (never saves; problems come back as errors) */
    async preview(body: unknown) {
        const input = toInput(body);
        const { items, problems } = await this.picked(input);
        const figures = computeMove(input, items);
        const dayProblem = this.dayProblem(input.occurredOn);
        if (dayProblem) figures.errors.push({ field: "occurredOn", message: dayProblem });
        for (const p of problems) figures.errors.push({ field: "transactionIds", message: p });
        const closed = isRealDay(input.occurredOn) ? await this.isClosed(input.occurredOn) : false;
        let available: number | null = null;
        if (input.flow === "ngn_bank") {
            available = (await this.available()).availableNgn;
            if (Number.isFinite(input.amountSent) && input.amountSent > available) {
                figures.errors.push({ field: "amountSent", message: `Only ₦${available.toLocaleString("en-NG", { minimumFractionDigits: 2 })} can be withdrawn now (profit earned, less the reserve and earlier withdrawals)` });
            }
        }
        const names = await this.names(figures.items.map((i) => i.userId));
        return {
            ...figures,
            items: figures.items.map((i) => ({ ...i, sourceAmount: r2(i.sourceAmount), userName: names.get(i.userId) ?? "" })),
            dayClosed: closed,
            availableNgn: available,
        };
    }

    /** Records a move done outside (or, for our bank, one sent from here by sendToBank) */
    async record(body: unknown, actor: Actor) {
        const input = toInput(body);
        const figures = await this.prepare(input);
        if (input.flow === "ngn_bank") {
            return this.withBankLock(async (tx, availableNgn) => this.insert(input, figures, actor, "record", tx, availableNgn));
        }
        return withTransaction(async (tx) => this.insert(input, figures, actor, "record", tx));
    }

    /** Pays profit out of Fincra to our bank (super admins) and records it */
    async sendToBank(body: unknown, actor: Actor) {
        if (!actor.superAdmin) throw superAdminOnly("send money to our bank");
        const input = toInput({ ...(body as object), flow: "ngn_bank", purpose: "own_money", occurredOn: lagosDay() });
        // Fincra's transfer fee is taken from our balance, not the amount: the bank gets the full amount
        input.amountLanded = input.amountSent;
        const bank = (await platformSettingsService.getOperations()).treasury.payoutBank;
        if (!bank) throw badRequest("Add our bank account first");
        if ((body as any)?.confirm !== true) throw badRequest("Confirm the transfer");
        const figures = await this.prepare(input);
        const move = await this.withBankLock(async (tx, availableNgn) => this.insert(input, figures, actor, "move_now", tx, availableNgn));
        try {
            const payout = await fincraService.createPayout({
                customerReference: move.reference,
                sourceCurrency: "NGN",
                destinationCurrency: "NGN",
                amount: Number(move.amountSent),
                paymentDestination: "bank_account",
                description: `SolutionPay profit withdrawal ${move.reference}`,
                beneficiary: { ...splitName(bank.accountName), accountHolderName: bank.accountName, accountNumber: bank.accountNumber, bankCode: bank.bankCode, country: "NG" },
            });
            const status = String(payout?.status || "processing").toLowerCase();
            const [updated] = await exec().update(treasuryMoves).set({
                status: status === "successful" ? "recorded" : status === "failed" ? "failed" : "processing",
                payout: { reference: payout?.reference ?? null, status, bank: { bankName: bank.bankName, accountNumber: bank.accountNumber, accountName: bank.accountName } },
                updatedAt: new Date(),
            }).where(eq(treasuryMoves.id, move.id)).returning();
            logger.info("Treasury: profit withdrawal sent to our bank", { reference: move.reference, amount: move.amountSent, status, by: actor.id });
            this.availableCache = null;
            return updated;
        } catch (error: any) {
            const rejected = error instanceof FincraError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
            const [updated] = await exec().update(treasuryMoves).set({
                status: rejected ? "failed" : "processing",
                payout: { status: rejected ? "failed" : "unknown", error: String(error?.message || "Fincra didn't accept the transfer").slice(0, 300), bank: { bankName: bank.bankName, accountNumber: bank.accountNumber, accountName: bank.accountName } },
                updatedAt: new Date(),
            }).where(eq(treasuryMoves.id, move.id)).returning();
            logger.error("Treasury: profit withdrawal to our bank failed", { reference: move.reference, rejected, error: error?.message });
            this.availableCache = null;
            if (rejected) throw errorResponseMessage.createError(422, `Fincra didn't accept the transfer: ${String(error?.message || "").slice(0, 200)}`, ErrorSeverity.MEDIUM);
            // Unclear: it may have gone. Left processing; "Check status" asks Fincra.
            return updated;
        }
    }

    /** Withdrawals to our bank one at a time, so two can't both fit under what's available */
    private async withBankLock<T>(fn: (tx: Executor, availableNgn: number) => Promise<T>): Promise<T> {
        this.availableCache = null;
        const available = await this.available(true);
        return withTransaction(async (tx) => {
            await lockKey(tx, "treasury-moves:bank");
            // Re-read what's already been withdrawn inside the lock (the profit part was just worked out)
            const [w] = await tx.select({ n: sql<string>`coalesce(sum(${treasuryMoves.amountSent}), 0)` }).from(treasuryMoves)
                .where(and(eq(treasuryMoves.flow, "ngn_bank"), inArray(treasuryMoves.status, WITHDRAWN)));
            const before = r2(available.earnedNgn - available.chargesNgn - available.reserveNgn);
            return fn(tx, r2(before - Number(w?.n ?? 0)));
        });
    }

    /**
     * Checks what was typed and the picked transactions, before anything is
     * written. Two moves picking the same transaction at once can both pass
     * here: the unique index on the items lets only the first be saved.
     */
    private async prepare(input: MoveInput): Promise<MoveFigures> {
        const dayProblem = this.dayProblem(input.occurredOn);
        if (dayProblem) throw badRequest(dayProblem, { field: "occurredOn" });
        const { items, problems } = await this.picked(input);
        if (problems.length) throw conflict(problems[0], { field: "transactionIds" });
        const figures = computeMove(input, items);
        if (figures.errors.length) throw badRequest(figures.errors[0].message, { field: figures.errors[0].field });
        return figures;
    }

    private async insert(input: MoveInput, figures: MoveFigures, actor: Actor, mode: "record" | "move_now", tx: Executor, availableNgn?: number) {
        if (input.flow === "ngn_bank") {
            const available = availableNgn ?? 0;
            if (!(input.amountSent <= available + 0.001)) {
                throw badRequest(`Only ₦${Math.max(0, available).toLocaleString("en-NG", { minimumFractionDigits: 2 })} can be withdrawn now (profit earned, less the reserve and earlier withdrawals)`);
            }
        }
        const closed = await this.isClosed(input.occurredOn, tx);
        const spec = FLOWS[input.flow];
        const status: MoveStatus = mode === "move_now" ? "processing" : closed && !actor.superAdmin ? "awaiting_approval" : "recorded";
        const reference = `TRM-${input.occurredOn.replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
        try {
            const [move] = await tx.insert(treasuryMoves).values({
                reference,
                flow: input.flow,
                mode,
                purpose: input.purpose,
                status,
                occurredOn: input.occurredOn,
                sourceCurrency: spec.source,
                destinationCurrency: spec.destination,
                amountSent: r2(input.amountSent),
                amountLanded: r2(input.amountLanded),
                usdtLocal: spec.rates.includes("usdtLocal") ? r6(input.usdtLocal) : null,
                usdtNgn: spec.rates.includes("usdtNgn") ? r6(input.usdtNgn) : null,
                ngnPerUnit: figures.ngnPerUnit,
                chargesNgn: r2(input.chargesNgn),
                selectedTotal: figures.selectedTotal,
                transactionCount: figures.items.length,
                note: input.note || null,
                createdBy: actor.id,
                ...(status === "recorded" && closed ? { decidedBy: actor.id, decidedAt: new Date(), decisionNote: "Recorded on a closed day by a super admin" } : {}),
            }).returning();
            if (figures.items.length) {
                await tx.insert(treasuryMoveItems).values(figures.items.map((i) => ({
                    moveId: move.id,
                    transactionId: i.transactionId,
                    amount: i.amount,
                    currency: i.currency,
                    sourceAmount: r6(i.sourceAmount),
                    unitRateNgn: i.unitRateNgn,
                })));
            }
            logger.info("Treasury: money move recorded", { reference, flow: input.flow, mode, status, transactions: figures.items.length, by: actor.id });
            this.availableCache = null;
            return move;
        } catch (error) {
            if (isUniqueViolation(error, "treasury_move_items_transaction_key")) throw conflict("Some of these transactions were just covered by another move. Refresh and pick again.");
            throw error;
        }
    }

    // ─────────────── Approvals, voiding, payouts ───────────────

    private async load(id: string, tx?: Executor) {
        if (!isUuid(id)) throw notFound();
        const [move] = await (tx ?? exec()).select().from(treasuryMoves).where(eq(treasuryMoves.id, id)).limit(1);
        if (!move) throw notFound();
        return move;
    }

    async decide(id: string, decision: "approve" | "reject", note: string, actor: Actor) {
        if (!actor.superAdmin) throw superAdminOnly("approve moves on closed days");
        const run = async (tx: Executor) => {
            const move = await this.load(id, tx);
            if (move.status !== "awaiting_approval") throw conflict("This move isn't waiting for approval");
            // A withdrawal waiting for approval already counts as withdrawn, so approving it takes nothing more
            if (decision === "reject") await tx.delete(treasuryMoveItems).where(eq(treasuryMoveItems.moveId, move.id));
            const [updated] = await tx.update(treasuryMoves).set({
                status: decision === "approve" ? "recorded" : "rejected",
                decidedBy: actor.id, decidedAt: new Date(), decisionNote: note.trim().slice(0, 300) || null, updatedAt: new Date(),
            }).where(and(eq(treasuryMoves.id, move.id), eq(treasuryMoves.status, "awaiting_approval"))).returning();
            if (!updated) throw conflict("This move was just decided");
            logger.info("Treasury: move decided", { reference: move.reference, decision, by: actor.id });
            this.availableCache = null;
            return updated;
        };
        return withTransaction(run);
    }

    /** A recorded move that was wrong: it stops counting and its transactions are free again */
    async void(id: string, reason: string, actor: Actor) {
        if (reason.trim().length < 5) throw badRequest("Say why it's being voided (at least 5 characters)");
        return withTransaction(async (tx) => {
            const move = await this.load(id, tx);
            if (!["recorded", "awaiting_approval", "failed"].includes(move.status)) throw conflict("Only recorded, waiting or failed moves can be voided");
            if (move.mode === "move_now" && move.status === "recorded") throw conflict("This money was sent from here and has left Fincra; it can't be voided");
            if (!actor.superAdmin && (await this.isClosed(move.occurredOn, tx))) throw superAdminOnly("change a move on a closed day");
            await tx.delete(treasuryMoveItems).where(eq(treasuryMoveItems.moveId, move.id));
            const [updated] = await tx.update(treasuryMoves).set({
                status: "voided", decidedBy: actor.id, decidedAt: new Date(), decisionNote: reason.trim().slice(0, 300), updatedAt: new Date(),
            }).where(eq(treasuryMoves.id, move.id)).returning();
            logger.info("Treasury: move voided", { reference: move.reference, by: actor.id });
            this.availableCache = null;
            return updated;
        });
    }

    /** Asks Fincra how a payout to our bank went */
    async refreshPayout(id: string) {
        const move = await this.load(id);
        if (move.mode !== "move_now" || move.status !== "processing") return move;
        const payout = await fincraService.getPayout(move.reference).catch(() => undefined);
        if (payout === undefined) throw errorResponseMessage.createError(422, "Couldn't reach Fincra. Try again in a minute.", ErrorSeverity.LOW);
        if (payout === null) {
            // Fincra has no such payout: it never went
            return this.settlePayout(move.reference, "failed", "Fincra has no record of this transfer");
        }
        const status = String((payout as any)?.status || "").toLowerCase();
        if (status === "successful" || status === "failed") return this.settlePayout(move.reference, status, (payout as any)?.reason);
        return move;
    }

    /** Fincra's payout webhook (TRM- references) and status checks */
    async settlePayout(reference: string, status: "successful" | "failed", reason?: string) {
        return withTransaction(async (tx) => {
            const [move] = await tx.select().from(treasuryMoves).where(eq(treasuryMoves.reference, reference)).limit(1);
            if (!move) return null;
            if (move.status !== "processing") return move;
            const [updated] = await tx.update(treasuryMoves).set({
                status: status === "successful" ? "recorded" : "failed",
                payout: { ...(move.payout ?? {}), status, ...(reason ? { error: String(reason).slice(0, 300) } : {}) },
                updatedAt: new Date(),
            }).where(and(eq(treasuryMoves.id, move.id), eq(treasuryMoves.status, "processing"))).returning();
            logger.info("Treasury: profit withdrawal settled", { reference, status });
            this.availableCache = null;
            return updated ?? move;
        });
    }

    // ─────────────── Days ───────────────

    async isClosed(day: string, tx?: Executor): Promise<boolean> {
        const [row] = await (tx ?? exec()).select({ day: treasuryDays.day }).from(treasuryDays).where(eq(treasuryDays.day, day)).limit(1);
        return !!row;
    }

    async closeDay(day: string, actor: Actor) {
        if (!isRealDay(day)) throw badRequest("Pick a day");
        if (day > lagosDay()) throw badRequest("A day can't be closed before it's happened");
        const [row] = await exec().insert(treasuryDays).values({ day, closedBy: actor.id }).onConflictDoNothing().returning();
        if (!row) throw conflict("That day is already closed");
        logger.info("Treasury: day closed", { day, by: actor.id });
        return row;
    }

    async reopenDay(day: string, actor: Actor) {
        if (!actor.superAdmin) throw superAdminOnly("reopen a day");
        if (!isRealDay(day)) throw badRequest("Pick a day");
        const [row] = await exec().delete(treasuryDays).where(eq(treasuryDays.day, day)).returning();
        if (!row) throw conflict("That day isn't closed");
        logger.info("Treasury: day reopened", { day, by: actor.id });
        return { day };
    }

    // ─────────────── Lists ───────────────

    async list(filter: { from?: string; to?: string; status?: string }) {
        const m = treasuryMoves;
        const rows = await exec().select().from(m)
            .where(and(
                filter.from && DAY.test(filter.from) ? gte(m.occurredOn, filter.from) : undefined,
                filter.to && DAY.test(filter.to) ? lte(m.occurredOn, filter.to) : undefined,
                filter.status === "awaiting_approval" ? eq(m.status, "awaiting_approval") : filter.status === "active" ? notInArray(m.status, ["voided", "rejected"]) : undefined,
            ))
            .orderBy(desc(m.occurredOn), desc(m.createdAt))
            .limit(300);
        const names = await this.names(rows.flatMap((r) => [r.createdBy, r.decidedBy].filter(Boolean) as string[]));
        const days = [...new Set(rows.map((r) => r.occurredOn))];
        const closed = days.length ? await exec().select().from(treasuryDays).where(inArray(treasuryDays.day, days)) : [];
        const closedNames = await this.names(closed.map((c) => c.closedBy).filter(Boolean) as string[]);
        const [waiting] = await exec().select({ n: sql<number>`count(*)::int` }).from(m).where(eq(m.status, "awaiting_approval"));
        return {
            moves: rows.map((r) => ({ ...r, createdByName: r.createdBy ? names.get(r.createdBy) ?? "" : "", decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? "" : "" })),
            closedDays: closed.map((c) => ({ day: c.day, closedAt: c.closedAt, closedByName: c.closedBy ? closedNames.get(c.closedBy) ?? "" : "" })),
            awaitingApproval: Number(waiting?.n ?? 0),
        };
    }

    async detail(id: string) {
        const move = await this.load(id);
        const items = await exec()
            .select({ i: treasuryMoveItems, reference: transactions.reference, user: transactions.user, at: transactions.createdAt })
            .from(treasuryMoveItems)
            .leftJoin(transactions, eq(transactions.id, treasuryMoveItems.transactionId))
            .where(eq(treasuryMoveItems.moveId, move.id))
            .orderBy(asc(transactions.createdAt));
        const names = await this.names([...items.map((r) => String(r.user)), move.createdBy, move.decidedBy].filter(Boolean) as string[]);
        return {
            move: { ...move, createdByName: move.createdBy ? names.get(move.createdBy) ?? "" : "", decidedByName: move.decidedBy ? names.get(move.decidedBy) ?? "" : "", dayClosed: await this.isClosed(move.occurredOn) },
            items: items.map((r) => ({ ...r.i, reference: r.reference ?? "", userName: r.user ? names.get(String(r.user)) ?? "" : "", at: r.at })),
        };
    }

    private async names(ids: string[]): Promise<Map<string, string>> {
        const unique = [...new Set(ids.filter((id) => isUuid(id)))];
        if (!unique.length) return new Map();
        const rows = await exec().select({ id: users.id, firstName: users.firstName, lastName: users.lastName }).from(users).where(inArray(users.id, unique));
        return new Map(rows.map((u) => [u.id, `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim()]));
    }

    // ─────────────── Profit ───────────────

    /** Naira per unit for transactions covered by counted moves: their cost (send) or worth (receive) */
    async ratesFor(transactionIds: string[]): Promise<Map<string, { unitRateNgn: number; reference: string }>> {
        if (!transactionIds.length) return new Map();
        const out = new Map<string, { unitRateNgn: number; reference: string }>();
        for (let i = 0; i < transactionIds.length; i += 1000) {
            const chunk = transactionIds.slice(i, i + 1000);
            const rows = await exec()
                .select({ transactionId: treasuryMoveItems.transactionId, unitRateNgn: treasuryMoveItems.unitRateNgn, reference: treasuryMoves.reference })
                .from(treasuryMoveItems)
                .innerJoin(treasuryMoves, eq(treasuryMoves.id, treasuryMoveItems.moveId))
                .where(and(inArray(treasuryMoveItems.transactionId, chunk), inArray(treasuryMoves.status, COUNTS)));
            for (const r of rows) if (Number(r.unitRateNgn) > 0) out.set(r.transactionId, { unitRateNgn: Number(r.unitRateNgn), reference: r.reference });
        }
        return out;
    }

    /** Charges of counted moves between two Lagos days, each with its day (they're taken off net profit) */
    async charges(from?: string, to?: string): Promise<Array<{ occurredOn: string; amountNgn: number }>> {
        const rows = await exec().select({ occurredOn: treasuryMoves.occurredOn, chargesNgn: treasuryMoves.chargesNgn }).from(treasuryMoves)
            .where(and(inArray(treasuryMoves.status, COUNTS), from ? gte(treasuryMoves.occurredOn, from) : undefined, to ? lte(treasuryMoves.occurredOn, to) : undefined));
        return rows.map((r) => ({ occurredOn: r.occurredOn, amountNgn: Number(r.chargesNgn) || 0 })).filter((r) => r.amountNgn > 0);
    }

    // ─────────────── What can go to our bank ───────────────

    async available(fresh = false) {
        if (!fresh && this.availableCache && Date.now() - this.availableCache.at < 60_000) return this.availableCache.value;
        const value = await this.computeAvailable();
        this.availableCache = { at: Date.now(), value };
        return value;
    }

    /**
     * Profit to date that can leave Fincra for our bank:
     *   gross profit earned − move charges − old "cost of moving money" − earlier withdrawals − the reserve
     */
    private async computeAvailable() {
        const { default: adminProfitService } = await import("./admin-profit.service");
        const rows = await adminProfitService.rows({});
        const earnedNgn = r2(rows.reduce((s, r) => s + (r.profitNgn ?? 0), 0));
        const pending = rows.filter((r) => r.profitNgn === null).length;
        const [c] = await exec().select({ n: sql<string>`coalesce(sum(${treasuryMoves.chargesNgn}), 0)` }).from(treasuryMoves).where(inArray(treasuryMoves.status, COUNTS));
        const [e] = await exec().select({ n: sql<string>`coalesce(sum(${treasuryExpenses.amountNgn}), 0)` }).from(treasuryExpenses);
        const [w] = await exec().select({ n: sql<string>`coalesce(sum(${treasuryMoves.amountSent}), 0)` }).from(treasuryMoves)
            .where(and(eq(treasuryMoves.flow, "ngn_bank"), inArray(treasuryMoves.status, WITHDRAWN)));
        const { treasury } = await platformSettingsService.getOperations();
        const chargesNgn = r2(Number(c?.n ?? 0) + Number(e?.n ?? 0));
        const withdrawnNgn = r2(Number(w?.n ?? 0));
        const reserveNgn = r2(treasury.reserveNgn ?? 0);
        return {
            earnedNgn,
            chargesNgn,
            withdrawnNgn,
            reserveNgn,
            availableNgn: Math.max(0, r2(earnedNgn - chargesNgn - withdrawnNgn - reserveNgn)),
            /** Transactions whose profit isn't known yet (not counted) */
            pendingProfit: pending,
            /** The profit list stops at 5,000 of each kind: older ones aren't counted */
            truncated: rows.length >= 5_000,
            payoutBank: treasury.payoutBank ?? null,
        };
    }
}

export default new TreasuryMovesService();
