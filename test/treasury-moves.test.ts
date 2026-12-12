import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fincra = vi.hoisted(() => ({
    createPayout: vi.fn(),
    getPayout: vi.fn(),
    listBanks: vi.fn(async () => []),
    resolveAccount: vi.fn(),
}));
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return { ...actual, default: fincra };
});
vi.mock("../src/services/yellowcard.service", () => ({
    default: { getRates: vi.fn(async () => ({ rates: [{ code: "NGN", buy: 1500, sell: 1480 }, { code: "KES", buy: 150, sell: 150 }] })) },
}));

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import treasuryMovesService, { computeMove, type Coverable, type MoveInput } from "../src/services/treasury-moves.service";
import adminProfitService from "../src/services/admin-profit.service";
import platformSettingsService from "../src/services/platform-settings.service";
import fincraWebhookService from "../src/services/fincra-webhook.service";
import { lagosDay } from "../src/services/usd-rates.service";
import { exec } from "../src/repositories/utils";
import { transactionDetails, transactions, treasuryMoves } from "../src/db/schema";
import { eq } from "drizzle-orm";

const input = (over: Partial<MoveInput>): MoveInput => ({
    flow: "ghs_ngn", purpose: "float", occurredOn: "2026-12-10",
    amountSent: NaN, amountLanded: NaN, usdtLocal: NaN, usdtNgn: NaN, chargesNgn: 0, transactionIds: [], note: "",
    ...over,
});
const item = (over: Partial<Coverable>): Coverable => ({
    transactionId: "t1", reference: "R1", at: new Date(), userId: "u", kind: "receive", amount: 1000, currency: "GHS",
    providerRate: null, usdRate: null, usdRateEstimated: false, sourceAmount: 1000, ...over,
});

describe("money moves: the figures", () => {
    it("GHS → USDT → NGN: naira per cedi, what should land after charges, and the difference", () => {
        const f = computeMove(input({ purpose: "user_funds", transactionIds: ["t1"], amountSent: 1000, usdtLocal: 12.5, usdtNgn: 1600, chargesNgn: 2000, amountLanded: 125_000 }), [item({})]);
        expect(f.errors).toEqual([]);
        expect(f.ngnPerUnit).toBe(128);
        expect(f.expectedLanded).toBe(126_000);
        expect(f.difference).toBe(-1000);
        expect(f.differencePercent).toBe(-0.79);
        expect(f.warnings).toEqual([]);
        expect(f.items[0].unitRateNgn).toBe(128);
        expect(f.selectedTotal).toBe(1000);
    });

    it("USD → NGN: a YellowCard transaction is re-costed through the move's naira per USD", () => {
        // 1,000 KES priced at ₦11 each through ₦1,500/USD: 7.33 USD; the move sold USD at ₦1,550
        const kes = item({ currency: "KES", providerRate: 11, usdRate: 1500, sourceAmount: (1000 * 11) / 1500 });
        const f = computeMove(input({ flow: "usd_ngn", purpose: "user_funds", transactionIds: ["t1"], amountSent: 7.33, usdtNgn: 1550, amountLanded: 11_361.5 }), [kes]);
        expect(f.errors).toEqual([]);
        expect(f.ngnPerUnit).toBe(1550);
        expect(f.items[0].unitRateNgn).toBeCloseTo(11.366667, 6);
        expect(f.expectedLanded).toBe(11_361.5);
        expect(f.selectedTotal).toBe(7.33);
    });

    it("NGN → USD: the USDT that should land after charges", () => {
        const f = computeMove(input({ flow: "ngn_usd", amountSent: 1_551_000, usdtNgn: 1550, chargesNgn: 1000, amountLanded: 1000 }), []);
        expect(f.expectedLanded).toBe(1000);
        expect(f.difference).toBe(0);
    });

    it("warns, without refusing, when what landed or what was sent is off", () => {
        const f = computeMove(input({ purpose: "user_funds", transactionIds: ["t1"], amountSent: 900, usdtLocal: 12.5, usdtNgn: 1600, amountLanded: 100_000 }), [item({})]);
        expect(f.errors).toEqual([]);
        expect(f.warnings.join(" ")).toMatch(/less than the rates/);
        expect(f.warnings.join(" ")).toMatch(/10% below the transactions' total/);
    });

    it("refuses what can't be right", () => {
        const msgs = (i: MoveInput, items: Coverable[] = []) => computeMove(i, items).errors.map((e) => e.field);
        // A rate typed the wrong way round
        expect(msgs(input({ amountSent: 10, amountLanded: 10, usdtLocal: 0.08, usdtNgn: 1600 }))).toContain("usdtLocal");
        expect(msgs(input({ amountSent: 10, amountLanded: 10, usdtLocal: 12, usdtNgn: 1.6 }))).toContain("usdtNgn");
        // Float tied to transactions; user funds without any
        expect(msgs(input({ purpose: "float", transactionIds: ["t1"], amountSent: 10, amountLanded: 10, usdtLocal: 12, usdtNgn: 1600 }), [item({})])).toContain("transactionIds");
        expect(msgs(input({ purpose: "user_funds", amountSent: 10, amountLanded: 10, usdtLocal: 12, usdtNgn: 1600 }))).toContain("transactionIds");
        // Charges bigger than the money; negative charges; nothing sent
        expect(msgs(input({ flow: "ngn_bank", purpose: "own_money", amountSent: 100, amountLanded: 50, chargesNgn: 200 }))).toContain("chargesNgn");
        expect(msgs(input({ flow: "ngn_bank", purpose: "own_money", amountSent: 100, amountLanded: 100, chargesNgn: -1 }))).toContain("chargesNgn");
        expect(msgs(input({ flow: "ngn_bank", purpose: "own_money", amountLanded: 100 }))).toContain("amountSent");
        // More can't land in our bank than left Fincra; our bank is only for our own money
        expect(msgs(input({ flow: "ngn_bank", purpose: "own_money", amountSent: 100, amountLanded: 101 }))).toContain("amountLanded");
        expect(msgs(input({ flow: "ngn_bank", purpose: "float", amountSent: 100, amountLanded: 100 }))).toContain("purpose");
    });
});

describe("money moves: recording", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        await resetTestDatabase();
        await bootstrapLedger();
        platformSettingsService.clearCache();
        (treasuryMovesService as any).availableCache = null;
        STAFF.id = (await createUser()).id;
        SUPER.id = (await createUser()).id;
    });

    const STAFF = { id: "", superAdmin: false };
    const SUPER = { id: "", superAdmin: true };
    let seq = 0;

    /** A completed Ghana account receive: GHS 1,000 credited ₦118,000 (₦2,000 fee) */
    const ghanaReceive = async (userId: string, ghs = 1000, credited = 118_000, fee = 2000) => {
        const [t] = await exec().insert(transactions).values({ user: userId, reference: `GH-${++seq}`, amount: ghs, fromCurrency: "GHS", currency: "NGN", detailType: "spotflow", status: "completed" } as any).returning();
        await exec().insert(transactionDetails).values({ transactionId: t.id, type: "spotflow", fromAmount: credited, feeAmount: fee } as any);
        return t;
    };
    /** A completed YellowCard send: KES 1,000 at ₦11 each (through ₦1,500/USD), user paid ₦12,000 with a ₦300 fee */
    const ycSend = async (userId: string) => {
        const [t] = await exec().insert(transactions).values({ user: userId, reference: `YC-${++seq}`, amount: 1000, fromCurrency: "NGN", currency: "KES", detailType: "yellowcard", status: "completed" } as any).returning();
        await exec().insert(transactionDetails).values({ transactionId: t.id, type: "yellowcard", fromAmount: 12_000, feeAmount: 300, providerRate: 11, providerUsdRate: 1500 } as any);
        return t;
    };
    const ghsMove = (ids: string[], over: Record<string, unknown> = {}) => ({
        flow: "ghs_ngn", purpose: "user_funds", occurredOn: "2026-12-10", transactionIds: ids,
        amountSent: "1,000", usdtLocal: 12.5, usdtNgn: 1600, chargesNgn: 2000, amountLanded: 126_000, ...over,
    });
    const profitOf = async (id: string) => (await adminProfitService.rows({})).find((r) => r.id === id)!;

    it("costs Ghana account receives at the move's rate in profit, and each transaction once", async () => {
        const user = await createUser();
        const t = await ghanaReceive(user.id);
        expect(await profitOf(t.id)).toMatchObject({ profitNgn: null, note: "Waiting for a money move" });
        expect((await treasuryMovesService.candidates("ghs_ngn", {})).transactions.map((c) => c.transactionId)).toEqual([t.id]);

        const move = await treasuryMovesService.record(ghsMove([t.id]), STAFF);
        expect(move).toMatchObject({ status: "recorded", ngnPerUnit: 128, transactionCount: 1, sourceCurrency: "GHS", destinationCurrency: "NGN" });
        // 1,000 cedis worth ₦128 each = ₦128,000; ₦118,000 was credited
        expect(await profitOf(t.id)).toMatchObject({ profitNgn: 10_000, providerRate: 128, moveReference: move.reference });

        // Covered: gone from the picker, and refused a second time
        expect((await treasuryMovesService.candidates("ghs_ngn", {})).transactions).toEqual([]);
        await expect(treasuryMovesService.record(ghsMove([t.id]), STAFF)).rejects.toMatchObject({ response_code: 409 });
        // Its charges come off net profit for that day
        expect(await treasuryMovesService.charges("2026-12-10", "2026-12-10")).toEqual([{ occurredOn: "2026-12-10", amountNgn: 2000 }]);
    });

    it("re-costs a YellowCard send at the move's naira per USD", async () => {
        const user = await createUser();
        const t = await ycSend(user.id);
        const before = await profitOf(t.id);
        expect(before.providerRate).toBe(11);
        await treasuryMovesService.record({ flow: "ngn_usd", purpose: "user_funds", occurredOn: "2026-12-10", transactionIds: [t.id], amountSent: 11_400, usdtNgn: 1560, amountLanded: 7.31 }, STAFF);
        const after = await profitOf(t.id);
        // ₦11 × 1,560 / 1,500 = ₦11.44 per KES: ₦40 more cost on 1,000 KES
        expect(after.providerRate).toBe(11.44);
        expect(after.profitNgn).toBe(before.profitNgn! - 440);
    });

    it("waits for a super admin on a closed day; rejecting frees the transactions", async () => {
        const user = await createUser();
        const t = await ghanaReceive(user.id);
        await treasuryMovesService.closeDay("2026-12-10", STAFF);
        await expect(treasuryMovesService.closeDay("2026-12-10", STAFF)).rejects.toMatchObject({ response_code: 409 });

        const waiting = await treasuryMovesService.record(ghsMove([t.id]), STAFF);
        expect(waiting.status).toBe("awaiting_approval");
        // Doesn't count until approved, but the transaction is held
        expect((await profitOf(t.id)).profitNgn).toBeNull();
        expect(await treasuryMovesService.charges()).toEqual([]);
        await expect(treasuryMovesService.record(ghsMove([t.id]), STAFF)).rejects.toMatchObject({ response_code: 409 });
        await expect(treasuryMovesService.decide(waiting.id, "approve", "", STAFF)).rejects.toMatchObject({ response_code: 403 });

        await treasuryMovesService.decide(waiting.id, "reject", "Wrong rate", SUPER);
        expect((await treasuryMovesService.candidates("ghs_ngn", {})).transactions).toHaveLength(1);

        // A super admin's own record on a closed day counts straight away
        const direct = await treasuryMovesService.record(ghsMove([t.id]), SUPER);
        expect(direct.status).toBe("recorded");
        expect((await profitOf(t.id)).profitNgn).toBe(10_000);
        // Staff can't void it while the day is closed; once reopened they can
        await expect(treasuryMovesService.void(direct.id, "Typed wrong", STAFF)).rejects.toMatchObject({ response_code: 403 });
        await expect(treasuryMovesService.reopenDay("2026-12-10", STAFF)).rejects.toMatchObject({ response_code: 403 });
        await treasuryMovesService.reopenDay("2026-12-10", SUPER);
        await treasuryMovesService.void(direct.id, "Typed wrong", STAFF);
        expect((await profitOf(t.id)).profitNgn).toBeNull();
        expect((await treasuryMovesService.candidates("ghs_ngn", {})).transactions).toHaveLength(1);
    });

    it("refuses future days and approving something not waiting", async () => {
        await expect(treasuryMovesService.record({ flow: "ngn_usd", purpose: "float", occurredOn: "2999-01-01", amountSent: 1550, usdtNgn: 1550, amountLanded: 1 }, STAFF)).rejects.toMatchObject({ response_code: 400 });
        const m = await treasuryMovesService.record({ flow: "ngn_usd", purpose: "float", occurredOn: "2026-12-10", amountSent: 1550, usdtNgn: 1550, amountLanded: 1 }, STAFF);
        await expect(treasuryMovesService.decide(m.id, "approve", "", SUPER)).rejects.toMatchObject({ response_code: 409 });
    });

    it("lets only profit above the reserve go to our bank, and settles the payout from Fincra's webhook", async () => {
        const user = await createUser();
        const t = await ghanaReceive(user.id);
        await treasuryMovesService.record(ghsMove([t.id]), STAFF); // ₦10,000 profit, ₦2,000 charges
        await platformSettingsService.updateSettings({ operations: { treasury: { reserveNgn: 3000, payoutBank: { bankCode: "058", bankName: "GTBank", accountNumber: "0123456789", accountName: "SolutionPay Ltd" } } } } as any, SUPER.id);
        expect(await treasuryMovesService.available(true)).toMatchObject({ earnedNgn: 10_000, chargesNgn: 2000, reserveNgn: 3000, withdrawnNgn: 0, availableNgn: 5000 });

        await expect(treasuryMovesService.record({ flow: "ngn_bank", purpose: "own_money", occurredOn: "2026-12-10", amountSent: 5000.01, amountLanded: 5000 }, STAFF)).rejects.toMatchObject({ response_code: 400 });
        await expect(treasuryMovesService.sendToBank({ amountSent: 4000, confirm: true }, STAFF)).rejects.toMatchObject({ response_code: 403 });
        await expect(treasuryMovesService.sendToBank({ amountSent: 4000 }, SUPER)).rejects.toMatchObject({ response_code: 400 });

        fincra.createPayout.mockResolvedValue({ reference: "fx-1", status: "processing" });
        const sent = await treasuryMovesService.sendToBank({ amountSent: 4000, confirm: true }, SUPER);
        expect(sent).toMatchObject({ status: "processing", mode: "move_now", occurredOn: lagosDay() });
        expect(fincra.createPayout).toHaveBeenCalledWith(expect.objectContaining({ customerReference: sent.reference, amount: 4000, beneficiary: expect.objectContaining({ accountNumber: "0123456789", bankCode: "058" }) }));
        // In flight counts as withdrawn: only ₦1,000 left
        expect((await treasuryMovesService.available(true)).availableNgn).toBe(1000);
        await expect(treasuryMovesService.sendToBank({ amountSent: 1500, confirm: true }, SUPER)).rejects.toMatchObject({ response_code: 400 });

        await fincraWebhookService.handle({ event: "payout.successful", data: { customerReference: sent.reference, reference: "fx-1", status: "successful" } });
        const [after] = await exec().select().from(treasuryMoves).where(eq(treasuryMoves.id, sent.id));
        expect(after.status).toBe("recorded");
        // Sent from here and gone: can't be voided
        await expect(treasuryMovesService.void(sent.id, "Changed my mind", SUPER)).rejects.toMatchObject({ response_code: 409 });
    });

    it("frees the money again when Fincra refuses the payout", async () => {
        const user = await createUser();
        const t = await ghanaReceive(user.id);
        await treasuryMovesService.record(ghsMove([t.id], { chargesNgn: 0 }), STAFF);
        await platformSettingsService.updateSettings({ operations: { treasury: { payoutBank: { bankCode: "058", bankName: "GTBank", accountNumber: "0123456789", accountName: "SolutionPay Ltd" } } } } as any, SUPER.id);
        const { FincraError } = await import("../src/services/fincra.service");
        fincra.createPayout.mockRejectedValue(new FincraError("Insufficient balance", 400));
        await expect(treasuryMovesService.sendToBank({ amountSent: 4000, confirm: true }, SUPER)).rejects.toMatchObject({ response_code: 422 });
        expect((await treasuryMovesService.available(true)).availableNgn).toBe(10_000);
    });

    it("previews without saving, flagging a closed day and picked transactions already covered", async () => {
        const user = await createUser();
        const t = await ghanaReceive(user.id);
        await treasuryMovesService.record(ghsMove([t.id]), STAFF);
        await treasuryMovesService.closeDay("2026-12-09", STAFF);
        const p = await treasuryMovesService.preview(ghsMove([t.id], { occurredOn: "2026-12-09" }));
        expect(p.dayClosed).toBe(true);
        expect(p.errors.map((e) => e.field)).toContain("transactionIds");
        expect((await exec().select().from(treasuryMoves)).length).toBe(1);
    });
});
