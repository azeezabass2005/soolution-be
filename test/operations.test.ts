import { describe, expect, it } from "vitest";
import { DEFAULT_OPERATIONS, OperationsError, hoursLabel, manualWindow, mergeOperations, routeIsOff } from "../src/common/operations";

/** A moment given in Lagos time (UTC+1) */
const lagos = (iso: string) => new Date(new Date(`${iso}Z`).getTime() - 60 * 60 * 1000);
const manual = DEFAULT_OPERATIONS.manual; // Monday–Friday, 08:00–20:00

describe("manual payment hours", () => {
    it("is open on a weekday between 8am and 8pm Lagos time", () => {
        expect(manualWindow(manual, lagos("2026-11-18T08:00:00")).open).toBe(true);   // Wednesday
        expect(manualWindow(manual, lagos("2026-11-18T19:59:00")).open).toBe(true);
    });

    it("is closed before opening, after closing and at weekends, and says when it reopens", () => {
        const early = manualWindow(manual, lagos("2026-11-18T07:59:00"));
        expect(early.open).toBe(false);
        expect(early.opensAt?.toISOString()).toBe(lagos("2026-11-18T08:00:00").toISOString());

        const late = manualWindow(manual, lagos("2026-11-18T20:00:00"));
        expect(late.opensAt?.toISOString()).toBe(lagos("2026-11-19T08:00:00").toISOString());

        const friday = manualWindow(manual, lagos("2026-11-20T21:00:00"));
        expect(friday.opensAt?.toISOString()).toBe(lagos("2026-11-23T08:00:00").toISOString()); // Monday
    });

    it("stays closed on the admin's closed dates", () => {
        const holiday = { ...manual, closedDates: ["2026-12-25"] };
        const christmas = manualWindow(holiday, lagos("2026-12-25T10:00:00"));
        expect(christmas.open).toBe(false);
        expect(christmas.opensAt?.toISOString()).toBe(lagos("2026-12-28T08:00:00").toISOString());
    });

    it("describes the hours", () => {
        expect(hoursLabel(manual)).toBe("8am–8pm WAT, Monday to Friday");
        expect(hoursLabel({ ...manual, days: [1, 3, 5], open: "09:30", close: "17:00" })).toBe("9:30am–5pm WAT, Monday, Wednesday and Friday");
    });
});

describe("saving operations settings", () => {
    it("keeps what isn't changed and checks what is", () => {
        const next = mergeOperations(DEFAULT_OPERATIONS, { manual: { rates: { GHS: "121.5" }, closedDates: ["2026-12-25", "2026-12-25"] }, pause: { payments: true } });
        expect(next.manual).toMatchObject({ rates: { GHS: 121.5 }, closedDates: ["2026-12-25"], days: [1, 2, 3, 4, 5], open: "08:00" });
        expect(next.pause).toMatchObject({ payments: true, logins: false });
    });

    it("refuses bad input", () => {
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { manual: { open: "8am" } })).toThrow(OperationsError);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { manual: { open: "20:00", close: "08:00" } })).toThrow("Closing time must be after opening time");
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { manual: { rates: { GHS: -1 } } })).toThrow(OperationsError);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { manual: { days: [7] } })).toThrow(OperationsError);
    });
});

describe("alert emails and the YellowCard naira reminder", () => {
    it("keeps a clean list of alert emails and refuses anything that isn't one", () => {
        const next = mergeOperations(DEFAULT_OPERATIONS, { alerts: { emails: [" Ops@Example.com ", "ops@example.com", "finance@example.com"] } });
        expect(next.alerts.emails).toEqual(["ops@example.com", "finance@example.com"]);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { alerts: { emails: ["not-an-email"] } })).toThrow(OperationsError);
    });

    it("reminds above ₦500,000 at YellowCard by default, and can be changed or turned off", () => {
        expect(DEFAULT_OPERATIONS.liquidity.yellowcardNgnMoveAbove).toBe(500_000);
        expect(mergeOperations(DEFAULT_OPERATIONS, { liquidity: { yellowcardNgnMoveAbove: 1_000_000 } }).liquidity.yellowcardNgnMoveAbove).toBe(1_000_000);
        expect(mergeOperations(DEFAULT_OPERATIONS, { liquidity: { yellowcardNgnMoveAbove: 0 } }).liquidity.yellowcardNgnMoveAbove).toBe(0);
    });
});

describe("switching a country or one direction off", () => {
    it("accepts a currency, a country, or either one way, and nothing else", () => {
        const next = mergeOperations(DEFAULT_OPERATIONS, { currencies: { off: ["kes", "XOF-BF", "send:ZAR", "RECEIVE:XAF-GA"] } });
        expect(next.currencies.off).toEqual(["KES", "RECEIVE:XAF-GA", "SEND:ZAR", "XOF-BF"]);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { currencies: { off: ["sideways:KES"] } })).toThrow(OperationsError);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { currencies: { off: ["SEND:NGN"] } })).toThrow("Naira can't be turned off");
    });

    it("keeps greyed-out routes apart from hidden ones, with the same keys", () => {
        const next = mergeOperations(DEFAULT_OPERATIONS, { currencies: { greyed: ["send:xof-tg", "RECEIVE:KES"] } });
        expect(next.currencies.greyed).toEqual(["RECEIVE:KES", "SEND:XOF-TG"]);
        expect(next.currencies.off).toEqual([]);
        // Saving one list leaves the other alone
        expect(mergeOperations(next, { currencies: { off: ["ZAR"] } }).currencies.greyed).toEqual(["RECEIVE:KES", "SEND:XOF-TG"]);
        expect(() => mergeOperations(DEFAULT_OPERATIONS, { currencies: { greyed: ["SEND:NGN"] } })).toThrow("Naira can't be turned off");
    });

    it("blocks only what was switched off", () => {
        const off = ["KES", "XOF-BF", "SEND:ZAR", "RECEIVE:XAF-GA"];
        expect(routeIsOff(off, "send", "KES")).toBe(true);
        expect(routeIsOff(off, "receive", "KES")).toBe(true);
        expect(routeIsOff(off, "send", "XOF", "BF")).toBe(true);
        expect(routeIsOff(off, "send", "XOF", "SN")).toBe(false);
        expect(routeIsOff(off, "send", "ZAR")).toBe(true);
        expect(routeIsOff(off, "receive", "ZAR")).toBe(false);
        expect(routeIsOff(off, "receive", "XAF", "GA")).toBe(true);
        expect(routeIsOff(off, "send", "XAF", "GA")).toBe(false);
        expect(routeIsOff(off, "receive", "XAF", "CM")).toBe(false);
    });
});
