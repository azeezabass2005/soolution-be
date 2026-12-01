import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sent: Array<{ endpoint: string; payload: any }> = [];
const dead = new Set<string>();
vi.mock("web-push", () => ({
    default: {
        generateVAPIDKeys: () => ({ publicKey: `pub-${Math.random()}`, privateKey: "priv" }),
        sendNotification: vi.fn(async (sub: { endpoint: string }, payload: string) => {
            if (dead.has(sub.endpoint)) throw Object.assign(new Error("Gone"), { statusCode: 410 });
            sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
        }),
    },
}));

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { createUser } from "./helpers/fixtures";
import pushService from "../src/services/push.service";
import inboxService from "../src/services/inbox.service";
import { exec } from "../src/repositories/utils";
import { pushSubscriptions } from "../src/db/schema";

const device = (n: string) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "k", auth: "a" } });
const settle = () => new Promise((r) => setTimeout(r, 100));

describe("Push notifications", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        sent.length = 0;
        dead.clear();
        await resetTestDatabase();
    });

    it("makes the signing keys once and reuses them", async () => {
        const a = await pushService.publicKey();
        expect(a).toMatch(/^pub-/);
        expect(await pushService.publicKey()).toBe(a);
    });

    it("pushes an in-app notification to each of the person's devices, and forgets dead ones", async () => {
        const user = await createUser();
        const other = await createUser();
        await pushService.subscribe(user.id, device("phone"));
        await pushService.subscribe(user.id, device("laptop"));
        await pushService.subscribe(other.id, device("other"));
        dead.add("https://push.example/laptop");
        await inboxService.toUser(user.id, { type: "payment.completed", title: "Payment sent", body: "KES 100 is on its way", link: "/dashboard/user" });
        await settle();
        expect(sent).toEqual([{ endpoint: "https://push.example/phone", payload: { title: "Payment sent", body: "KES 100 is on its way", link: "/dashboard/user", tag: "payment.completed" } }]);
        const left = await exec().select().from(pushSubscriptions);
        expect(left.map((d) => d.endpoint).sort()).toEqual(["https://push.example/other", "https://push.example/phone"]);
    });

    it("moves a browser to whoever signed in there last, and turns off on request", async () => {
        const a = await createUser();
        const b = await createUser();
        await pushService.subscribe(a.id, device("shared"));
        await pushService.subscribe(b.id, device("shared"));
        expect(await pushService.sendTo([a.id], { title: "x" })).toBe(0);
        expect(await pushService.sendTo([b.id], { title: "x" })).toBe(1);
        await pushService.unsubscribe(b.id, "https://push.example/shared");
        expect(await exec().select().from(pushSubscriptions)).toHaveLength(0);
        await expect(pushService.subscribe(a.id, { endpoint: "http://insecure" , keys: { p256dh: "k", auth: "a" } })).rejects.toThrow("aren't valid");
    });
});
