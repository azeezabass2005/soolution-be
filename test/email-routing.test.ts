import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ main: [] as any[], backup: [] as any[], mainDown: false }));
vi.hoisted(() => {
    Object.assign(process.env, {
        MAIL_HOST: "smtp.zeptomail.com", MAIL_USERNAME: "emailapikey", MAIL_PASSWORD: "x", MAIL_FROM: "SolutionPay <no-reply@solutionpay.co>",
        MAIL_FALLBACK_HOST: "smtp.gmail.com", MAIL_FALLBACK_USERNAME: "g", MAIL_FALLBACK_PASSWORD: "y", MAIL_FALLBACK_FROM: "SolutionPay <backup@gmail.com>",
        MAIL_BULK_DAILY_LIMIT: "2",
    });
});
vi.mock("nodemailer", () => ({
    default: {
        createTransport: (opts: { host: string }) => ({
            verify: async () => true,
            sendMail: async (mail: any) => {
                if (opts.host === "smtp.zeptomail.com") {
                    if (sent.mainDown) throw new Error("421 try later");
                    sent.main.push(mail);
                } else sent.backup.push(mail);
                return { messageId: "m" };
            },
        }),
    },
}));

import EmailService from "../src/utils/email.utils";

describe("Email routing", () => {
    const email = new EmailService();
    beforeEach(() => {
        sent.main.length = 0;
        sent.backup.length = 0;
        sent.mainDown = false;
    });

    it("sends account emails through the main sender", async () => {
        await email.sendNotificationEmail("a@x.com", { title: "Your code", message: "123456" });
        expect(sent.main).toHaveLength(1);
        expect(sent.main[0].from).toContain("no-reply@solutionpay.co");
        expect(sent.backup).toHaveLength(0);
    });

    it("falls back to the backup when the main sender fails", async () => {
        sent.mainDown = true;
        await email.sendNotificationEmail("a@x.com", { title: "Your code", message: "123456" });
        expect(sent.backup).toHaveLength(1);
        expect(sent.backup[0].from).toContain("backup@gmail.com");
    });

    it("sends campaigns only through the backup, up to the daily limit", async () => {
        await email.sendNotificationEmail("a@x.com", { title: "Offer", message: "Hi", type: "marketing" } as any);
        await email.sendNotificationEmail("b@x.com", { title: "Offer", message: "Hi", type: "marketing" } as any);
        await expect(email.sendNotificationEmail("c@x.com", { title: "Offer", message: "Hi", type: "marketing" } as any)).rejects.toThrow("Daily limit");
        expect(sent.main).toHaveLength(0);
        expect(sent.backup.map((m) => m.to)).toEqual(["a@x.com", "b@x.com"]);
    });
});

describe("Sender details (ZeptoMail terms)", () => {
    it("puts the company and the support email (no address, phone or abuse line) in both parts of every email", async () => {
        sent.main.length = 0;
        await new EmailService().sendNotificationEmail("a@x.com", { title: "Your code", message: "123456" });
        const mail = sent.main[0];
        for (const part of [mail.html, mail.text]) {
            expect(part).toContain("Soolution Technologies Ltd.");
            expect(part).toContain("Solution Pay is operated by Soolution Technologies Ltd.");
            expect(part).not.toContain("Admiralty");
            expect(part).toContain("support@solutionpay.co");
            expect(part).not.toContain("+234");
            expect(part).not.toContain("Report abuse");
        }
    });
});
