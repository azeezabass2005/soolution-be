import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { notifyAdmins } = vi.hoisted(() => ({ notifyAdmins: vi.fn(async () => undefined) }));
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendTransactionNotification = vi.fn();
        notifyAdmins = notifyAdmins;
        sendNotification = vi.fn();
    },
}));

// Naira per USD and per unit, changed by each test
const state = vi.hoisted(() => ({ quotes: new Map<string, { buy: number; sell: number }>() }));
vi.mock("../src/services/yc-rate.service", () => ({ default: { usdQuotes: vi.fn(async () => state.quotes) } }));
vi.mock("../src/services/usd-rates.service", () => ({ default: { current: vi.fn(async () => ({ rate: 1500, source: "yellowcard" })) } }));
vi.mock("../src/services/ogateway.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/ogateway.service")>();
    return {
        ...actual,
        default: {
            ngnPerUnit: vi.fn(async () => 11),
            getBalances: vi.fn(async () => [{ currency: "NGN", available: 100_000 }, { currency: "KES", available: 0 }]),
            convert: vi.fn(async (input: { amount: number }) => ({ convertedAmount: input.amount / 11 })),
        },
    };
});

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { exec } from "../src/repositories/utils";
import { moneyMoves, rateSamples, transactionDetails, transactions } from "../src/db/schema";
import platformSettingsService from "../src/services/platform-settings.service";
import moneyMovementService from "../src/services/money-movement.service";
import ogatewayService from "../src/services/ogateway.service";
import { DEFAULT_OPERATIONS, OperationsError, mergeOperations } from "../src/common/operations";
import { ROLE_MAP } from "../src/common/constant";

const og = ogatewayService as unknown as Record<string, ReturnType<typeof vi.fn>>;

/** A send paid from a provider wallet, `ngn` naira of cost */
const send = async (userId: string, provider: "yellowcard" | "fincra" | "ogateway", currency: string, amount: number, ngn: number, at = new Date()) => {
    const [t] = await exec().insert(transactions).values({
        user: userId, reference: `S-${Math.random().toString(36).slice(2)}`, amount, currency, fromCurrency: "NGN",
        detailType: provider as any, status: "completed" as any, createdAt: at,
    }).returning();
    await exec().insert(transactionDetails).values({ transactionId: t.id, type: provider as any, fromAmount: ngn, feeAmount: 0 } as any);
    return t.id;
};

const settings = async (moneyMovement: Record<string, unknown>, admin: string) =>
    platformSettingsService.updateSettings({ operations: { moneyMovement } } as any, admin);

describe("money movement settings", () => {
    it("starts with every mode on and checks what's changed", () => {
        const base = { ...DEFAULT_OPERATIONS };
        expect(base.moneyMovement).toMatchObject({ volatile: { on: true, movePercent: 0.3, windowMinutes: 30, everyMinutes: 60 }, batch: { minCount: 2, maxAmountNgn: 500_000 }, large: { minAmountNgn: 500_000 }, daily: { time: "23:00" }, autoConvert: false });
        const next = mergeOperations(base, { moneyMovement: { volatile: { movePercent: 0.5 }, daily: { on: false } } });
        expect(next.moneyMovement.volatile).toMatchObject({ on: true, movePercent: 0.5 });
        expect(next.moneyMovement.daily.on).toBe(false);
        expect(() => mergeOperations(base, { moneyMovement: { daily: { time: "25:00" } } })).toThrow(OperationsError);
        expect(() => mergeOperations(base, { moneyMovement: { batch: { minCount: 0 } } })).toThrow(OperationsError);
    });
});

describe("when money moves", () => {
    let admin: string;
    let user: string;
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.clearAllMocks();
        await resetTestDatabase();
        await bootstrapLedger();
        admin = (await createUser({ role: ROLE_MAP.ADMIN as any })).id;
        user = (await createUser()).id;
        state.quotes = new Map([["NGN", { buy: 1500, sell: 1490 }], ["KES", { buy: 130, sell: 129 }]]);
        // Daily off unless a test turns it on (so the hour the tests run doesn't matter)
        await settings({ daily: { on: false } }, admin);
    });

    it("moves a large send's money on its own, and batches the small ones once there are enough", async () => {
        const big = await send(user, "yellowcard", "KES", 50_000, 600_000);
        const small1 = await send(user, "ogateway", "KES", 1_000, 11_000);
        let created = await moneyMovementService.run();
        expect(created.map((m) => m.mode)).toEqual(["large"]);
        expect(created[0].transactionIds).toEqual([big]);
        // YellowCard pays from our USD there: ₦600,000 at ₦1,500 = $400
        expect(created[0].plan).toEqual([expect.objectContaining({ provider: "yellowcard", currency: "USD", amount: 400, amountNgn: 600_000, sends: 1 })]);
        expect(notifyAdmins).toHaveBeenCalledTimes(1);

        // One small send isn't a batch; a second one makes it
        expect(await moneyMovementService.run()).toEqual([]);
        const small2 = await send(user, "ogateway", "KES", 500, 5_500);
        created = await moneyMovementService.run();
        expect(created.map((m) => m.mode)).toEqual(["batch"]);
        expect([...created[0].transactionIds].sort()).toEqual([small1, small2].sort());
        expect(created[0].plan).toEqual([expect.objectContaining({ provider: "ogateway", currency: "KES", amount: 1_500, sends: 2 })]);
        expect(created[0].status).toBe("due");
        // Covered sends aren't counted again
        expect(await moneyMovementService.run()).toEqual([]);
    });

    it("converts at OGateway on its own when that's switched on", async () => {
        await settings({ autoConvert: true }, admin);
        await send(user, "ogateway", "KES", 1_000, 11_000);
        await send(user, "ogateway", "KES", 1_000, 11_000);
        const [move] = await moneyMovementService.run();
        // 2,000 KES at ₦11, plus 2% for the rate moving and fees
        expect(og.convert).toHaveBeenCalledWith({ source: "NGN", destination: "KES", amount: 22_440 });
        expect(move.status).toBe("done");
        expect(move.executed).toEqual([expect.objectContaining({ ok: true, currency: "KES", amountNgn: 22_440 })]);
    });

    it("doesn't convert when OGateway's naira wallet can't cover it, and leaves the move for a person", async () => {
        await settings({ autoConvert: true }, admin);
        og.getBalances.mockResolvedValueOnce([{ currency: "NGN", available: 100 }]);
        await send(user, "ogateway", "KES", 1_000, 11_000);
        await send(user, "ogateway", "KES", 1_000, 11_000);
        const [move] = await moneyMovementService.run();
        expect(og.convert).not.toHaveBeenCalled();
        expect(move.status).toBe("due");
        expect(String((move.executed as any)[0].reason)).toMatch(/naira wallet has ₦100/);
        // A person marks it done
        expect((await moneyMovementService.decide(move.id, "done", admin))?.status).toBe("done");
        expect(await moneyMovementService.decide(move.id, "done", admin)).toBeNull();
    });

    it("a fast market overrides the other modes, and moves on its own clock", async () => {
        const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
        await exec().insert(rateSamples).values({ key: "USD", ngnPer: 1500, at: tenMinutesAgo });
        // Now ₦1,510: 0.67% in ten minutes
        state.quotes = new Map([["NGN", { buy: 1510, sell: 1500 }]]);
        await send(user, "fincra", "GHS", 100, 12_000);
        const created = await moneyMovementService.run();
        expect(created.map((m) => m.mode)).toEqual(["volatile"]);
        expect(created[0].reason).toMatch(/USD moved 0\.667% within 30 minutes/);
        expect(created[0].plan).toEqual([expect.objectContaining({ provider: "fincra", currency: "NGN", amountNgn: 12_000 })]);
        // Not again within the hour, even with new sends (and no batch while the market is fast)
        await send(user, "fincra", "GHS", 100, 12_000);
        await send(user, "fincra", "GHS", 100, 12_000);
        expect(await moneyMovementService.run()).toEqual([]);
        expect(await exec().select().from(moneyMoves)).toHaveLength(1);
    });

    it("closes the day once, at the time set", async () => {
        await settings({ daily: { on: true, time: "00:00" } }, admin);
        const [first] = await moneyMovementService.run();
        expect(first.mode).toBe("daily");
        // Nothing to move: recorded as done
        expect(first.status).toBe("done");
        expect(await moneyMovementService.run()).toEqual([]);
    });

    it("watches only USD at YellowCard (not its other currency pairs) for a fast market", async () => {
        const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
        await exec().insert(rateSamples).values([{ key: "KES", ngnPer: 10, at: tenMinutesAgo }, { key: "USD", ngnPer: 1500, at: tenMinutesAgo }]);
        // KES moved 50% at YellowCard, USD didn't move
        state.quotes = new Map([["NGN", { buy: 1500, sell: 1490 }], ["KES", { buy: 100, sell: 99 }]]);
        await moneyMovementService.sampleRates();
        const samples = await exec().select().from(rateSamples);
        expect(samples.filter((s) => s.key === "KES")).toHaveLength(1);
        const vol = await moneyMovementService.volatility({ on: true, movePercent: 0.3, windowMinutes: 30, everyMinutes: 60 } as any);
        expect(vol.active).toBe(false);
        expect(vol.worst?.key).toBe("USD");
    });
});
