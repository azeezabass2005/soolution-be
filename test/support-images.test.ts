import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stored: Record<string, Buffer> = {};
vi.mock("../src/services/storage.service", () => ({
    StorageService: class {
        uploadFile = vi.fn(async (key: string, buffer: Buffer) => { stored[key] = buffer; return { success: true, file: { key } }; });
        getFileUrl = vi.fn(async (key: string) => `https://files.test/${key}?signed=1`);
    },
}));
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = { sendNotificationEmail: vi.fn() };
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn(async () => undefined);
    },
}));

import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import supportService from "../src/services/support.service";

const png = (name = "screen.png", size = 1200) => ({ buffer: Buffer.alloc(size, 1), mimetype: "image/png", originalname: name, size });

describe("support screenshots", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        await bootstrapLedger();
    });

    it("stores images privately with the message and shows them through short-lived links", async () => {
        const user = await createUser();
        const ticket: any = await supportService.open(user.id, { subject: "Transfer missing", body: "See the screenshot please" }, [png()]);
        const [first] = ticket.messages;
        expect(first.attachments).toHaveLength(1);
        expect(first.attachments[0]).toMatchObject({ name: "screen.png", mimeType: "image/png" });
        expect(first.attachments[0].url).toMatch(new RegExp(`^https://files.test/support/${ticket.id}/.+\\.png\\?signed=1$`));
        expect(Object.keys(stored).some((k) => k.startsWith(`support/${ticket.id}/`))).toBe(true);
    });

    it("lets a screenshot stand in for words, but not nothing at all", async () => {
        const user = await createUser();
        const ticket: any = await supportService.open(user.id, { subject: "Look at this", body: "" }, [png()]);
        const replied: any = await supportService.replyAsUser(user.id, ticket.id, "", [png("second.jpg")]);
        expect(replied.messages).toHaveLength(2);
        await expect(supportService.replyAsUser(user.id, ticket.id, "")).rejects.toMatchObject({ response_code: 400 });
        await expect(supportService.open(user.id, { subject: "Hello", body: "hi" })).rejects.toMatchObject({ response_code: 400 });
    });

    it("refuses files that aren't images, big images, and more than three", async () => {
        const user = await createUser();
        const pdf = { ...png("doc.pdf"), mimetype: "application/pdf" };
        await expect(supportService.open(user.id, { subject: "Receipt", body: "Here it is" }, [pdf])).rejects.toMatchObject({ response_code: 400 });
        await expect(supportService.open(user.id, { subject: "Receipt", body: "Here it is" }, [png("big.png", 6 * 1024 * 1024)])).rejects.toMatchObject({ response_code: 400 });
        await expect(supportService.open(user.id, { subject: "Receipt", body: "Here it is" }, [png(), png(), png(), png()])).rejects.toMatchObject({ response_code: 400 });
        // Nothing half-made is left behind
        expect(await supportService.listMine(user.id)).toHaveLength(0);
    });
});
