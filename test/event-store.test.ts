import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { EventStoreTransport, keepEvent, toEventRow } from "../src/utils/event-store.transport";
import { exec } from "../src/repositories/utils";
import { appEvents } from "../src/db/schema";

describe("stored warnings and errors", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);

    it("keeps warnings, errors and serious refusals; leaves out bots and a user's own 4xx", () => {
        expect(keepEvent("error", "YellowCard payment submission failed — wallet refunded", {})).toBe(true);
        expect(keepEvent("warn", "Liquidity: OGateway balance unavailable", {})).toBe(true);
        expect(keepEvent("info", "Sweep complete", {})).toBe(false);
        expect(keepEvent("warn", "Route not found", {})).toBe(false);
        expect(keepEvent("error", "Error 401: Invalid credentials", { severity: "LOW" })).toBe(false);
        expect(keepEvent("error", "Error 400: We couldn't send this payment right now.", { severity: "HIGH" })).toBe(true);
        expect(keepEvent("error", "Error 500: Something broke", { severity: "MEDIUM" })).toBe(true);
    });

    it("names the provider and transaction, and keeps secrets and ID numbers out", () => {
        const row = toEventRow("error", "YellowCard payment submission failed — wallet refunded", {
            transactionId: "0b9c3e1a-2f4d-4c5b-9a7e-1d2c3b4a5f60",
            sequenceId: "SP_TX_ABC",
            ycError: { message: "invalid destination" },
            pin: "1234",
            apiKey: "secret",
            sender: { idNumber: "A1234567", dob: "1990-01-01", name: "Ada" },
        });
        expect(row).toMatchObject({ level: "error", provider: "yellowcard", transactionId: "0b9c3e1a-2f4d-4c5b-9a7e-1d2c3b4a5f60", reference: "SP_TX_ABC" });
        const text = JSON.stringify(row.context);
        expect(text).not.toContain("1234\"");
        expect(text).not.toContain("secret");
        expect(text).not.toContain("A1234567");
        expect(text).not.toContain("1990-01-01");
        expect(text).toContain("invalid destination");
        expect(text).toContain("Ada");
    });

    it("writes them to the database in batches", async () => {
        const transport = new EventStoreTransport();
        await new Promise<void>((done) => transport.log({ level: "warn", message: "OGateway request failed", status: 403, path: "/rates" }, done));
        await new Promise<void>((done) => transport.log({ level: "info", message: "Job finished" }, done));
        await transport.flush();
        const rows = await exec().select().from(appEvents);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ level: "warn", provider: "ogateway", message: "OGateway request failed", context: { status: 403, path: "/rates" } });
    });
});
