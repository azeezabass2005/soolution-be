import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import userActivityService, { describeUserAction, pickDetails } from "../src/services/user-activity.service";

describe("Customer activity", () => {
    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
    });
    afterAll(stopTestDatabase);

    it("names the routes it keeps and ignores the rest", () => {
        expect(describeUserAction("POST", "/yellowcard")).toBe("Tried to send");
        expect(describeUserAction("POST", "/fincra/collect")).toBe("Tried to receive");
        expect(describeUserAction("POST", "/wallet/withdraw")).toBe("Tried to withdraw");
        expect(describeUserAction("GET", "/notifications")).toBeNull();
        expect(describeUserAction("POST", "/yellowcard/poll-status/abc")).toBeNull();
    });

    it("keeps amounts and currencies, masks account numbers, drops secrets", () => {
        expect(pickDetails({ amount: 5000, currency: "KES", pin: "1234", destination: { accountNumber: "0712345678", accountName: "A Person", network: "Mpesa" } }))
            .toEqual({ amount: 5000, currency: "KES", accountNumber: "•••5678", network: "Mpesa" });
    });

    it("shows a refused send with its reason on the timeline", async () => {
        const user = await createUser();
        await userActivityService.record({ userId: user.id, method: "POST", path: "/yellowcard", status: 400, message: "Insufficient balance", input: { amount: 10, currency: "KES" }, userAgent: "okhttp/4.12" });
        await userActivityService.record({ userId: user.id, method: "GET", path: "/notifications", status: 200 });
        const items = await userActivityService.timeline(user.id);
        const attempt = items.find((i) => i.kind === "attempt")!;
        expect(attempt).toMatchObject({ title: "Tried to send", outcome: "refused", note: "Insufficient balance", platform: "app", details: { amount: 10, currency: "KES" } });
        expect(items.filter((i) => i.kind === "attempt")).toHaveLength(1);
        expect(items.some((i) => i.title === "Signed up")).toBe(true);
    });
});
