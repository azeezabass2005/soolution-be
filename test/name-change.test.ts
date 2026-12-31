import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "net";
import type { Server } from "http";

const sentEmails = vi.hoisted(() => [] as any[]);
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = { sendNotificationEmail: vi.fn(async (...args: any[]) => { sentEmails.push(args); }), sendWelcomeEmail: vi.fn(), verifyConnection: vi.fn(async () => true) };
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        initializeWhatsApp = vi.fn();
    },
}));

import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import App from "../src/app";
import TokenBuilder from "../src/utils/token.utils";
import { ROLE_MAP } from "../src/common/constant";
import userRepository from "../src/repositories/user.repository";
import { exec } from "../src/repositories/utils";
import { auditLogs, receiveAccounts } from "../src/db/schema";
import { and, eq } from "drizzle-orm";
import { matchNameOnId } from "../src/utils/name-match.utils";

const tokenFor = (user: any) => new TokenBuilder().build().createToken(user, { expiresIn: "1h" } as any);

describe("correcting an account's name", () => {
    let server: Server;
    let base: string;
    const call = async (method: string, path: string, user: { id: string }, body?: unknown) => {
        const fresh = await userRepository.findById(user.id);
        const response = await fetch(`${base}/api/v1${path}`, {
            method,
            headers: { "content-type": "application/json", authorization: `Bearer ${tokenFor(fresh)}` },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };

    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        const app = new App();
        server = app.app.listen(0);
        await new Promise((resolve) => server.once("listening", resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        await stopTestDatabase();
    });

    it("lets an unverified user fix their own name (one letter is fine), logs it and tells them", async () => {
        const user = await createUser({ identityStatus: "failed", firstName: "Sy", lastName: "Sy Sy" } as any);
        expect((await call("GET", "/protected/users/name", user)).body.data).toEqual({ editable: true });
        const changed = await call("PATCH", "/protected/users/name", user, { firstName: "  S ", lastName: "Sy" });
        expect(changed.status).toBe(200);
        expect(changed.body.data).toMatchObject({ firstName: "S", lastName: "Sy", changed: true });
        expect(await userRepository.findById(user.id)).toMatchObject({ firstName: "S", lastName: "Sy" });
        const [log] = await exec().select().from(auditLogs).where(and(eq(auditLogs.userId, user.id), eq(auditLogs.action, "PROFILE_NAME_CHANGED")));
        expect(log).toMatchObject({ beforeValue: { firstName: "Sy", lastName: "Sy Sy" }, afterValue: { firstName: "S", lastName: "Sy" } });
        expect(sentEmails.some(([, email]) => email.title === "Your account name was changed")).toBe(true);
    });

    it("refuses names that aren't names", async () => {
        const user = await createUser({ identityStatus: "unverified" } as any);
        expect((await call("PATCH", "/protected/users/name", user, { firstName: "", lastName: "Sy" })).status).toBe(400);
        expect((await call("PATCH", "/protected/users/name", user, { firstName: "Ada1", lastName: "Sy" })).status).toBe(400);
        expect((await call("PATCH", "/protected/users/name", user, { firstName: "<b>", lastName: "Sy" })).status).toBe(400);
        expect((await call("PATCH", "/protected/users/name", user, { firstName: "Adé", lastName: "O'Neil-Smith" })).status).toBe(200);
    });

    it("locks the name once they're verified, being checked, or have an account number", async () => {
        const verified = await createUser({ identityStatus: "verified" } as any);
        const pending = await createUser({ identityStatus: "pending" } as any);
        const withAccount = await createUser({ identityStatus: "unverified" } as any);
        await exec().insert(receiveAccounts).values({ user: withAccount.id, currency: "NGN", provider: "fincra", providerAccountId: `va-${withAccount.id}`, accountNumber: "0000000001", accountName: "Ada Lovelace" } as any);
        for (const user of [verified, pending, withAccount]) {
            expect((await call("GET", "/protected/users/name", user)).body.data.editable).toBe(false);
            expect((await call("PATCH", "/protected/users/name", user, { firstName: "Eve", lastName: "Other" })).status).toBe(403);
            expect(await userRepository.findById(user.id)).toMatchObject({ firstName: "Ada", lastName: "Lovelace" });
        }
    });

    it("lets staff with the identity permission correct anyone's name, with a reason, and says when an account number keeps the old one", async () => {
        const boss = await createUser({ role: ROLE_MAP.ADMIN } as any);
        const someone = await createUser();
        const user = await createUser({ identityStatus: "verified" } as any);
        await exec().insert(receiveAccounts).values({ user: user.id, currency: "NGN", provider: "fincra", providerAccountId: `va-${user.id}`, accountNumber: "0000000002", accountName: "Ada Lovelace" } as any);

        expect((await call("POST", `/protected/identity/users/${user.id}/name`, someone, { firstName: "Sy", lastName: "Ba", reason: "typo" })).status).toBe(403);
        expect((await call("POST", `/protected/identity/users/${user.id}/name`, boss, { firstName: "Sy", lastName: "Ba" })).status).toBe(400);
        const done = await call("POST", `/protected/identity/users/${user.id}/name`, boss, { firstName: "Sy", lastName: "Ba", reason: "Signed up as Sy Sy" });
        expect(done.status).toBe(200);
        expect(done.body.data).toMatchObject({ firstName: "Sy", lastName: "Ba", changed: true, accountNumberKeepsOldName: true });
        const [log] = await exec().select().from(auditLogs).where(and(eq(auditLogs.userId, user.id), eq(auditLogs.action, "PROFILE_NAME_CHANGED")));
        expect(log.metadata).toMatchObject({ by: boss.id, reason: "Signed up as Sy Sy" });
    });

    it("signs up with one-letter names", async () => {
        const response = await fetch(`${base}/api/v1/public/auth/register`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ firstName: "S", lastName: "Y", email: "x@x", password: "x", acceptedTerms: true }),
        });
        const body = await response.json();
        // Refused for the email and password, never for the names
        const refused = (body.details?.issues ?? []).map((issue: any) => issue.path?.[0]);
        expect(refused).toContain("email");
        expect(refused).not.toContain("firstName");
        expect(refused).not.toContain("lastName");
    });
});

describe("matching a short name with the ID", () => {
    it("finds a one-letter name, and still ignores initials beside a full name", () => {
        expect(matchNameOnId({ firstName: "S", lastName: "Ba" }, { fullName: "S BA" }).match).toBe(true);
        expect(matchNameOnId({ firstName: "Sy", lastName: "Ba" }, { firstName: "SY", lastName: "BA" }).match).toBe(true);
        expect(matchNameOnId({ firstName: "John A.", lastName: "Smith" }, { fullName: "JOHN SMITH" }).match).toBe(true);
        expect(matchNameOnId({ firstName: "S", lastName: "Ba" }, { fullName: "TOLU BA" }).match).toBe(false);
    });
});
