import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "net";
import type { Server } from "http";

vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = { sendNotificationEmail: vi.fn(async () => undefined), verifyConnection: vi.fn(async () => true) };
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn(async () => undefined);
        sendNotification = vi.fn(async () => undefined);
        initializeWhatsApp = vi.fn();
    },
}));

import config from "../src/config/env.config";
import App from "../src/app";
import TokenBuilder from "../src/utils/token.utils";
import spotflowService from "../src/services/spotflow.service";
import adminAccessService from "../src/services/admin-access.service";
import userRepository from "../src/repositories/user.repository";
import { exec } from "../src/repositories/utils";
import { receiveAccounts, treasuryTransfers } from "../src/db/schema";
import { startTestDatabase, stopTestDatabase } from "./helpers/db";
import { bootstrapLedger, createUser } from "./helpers/fixtures";
import { ROLE_MAP } from "../src/common/constant";

const tokenFor = (user: any) => new TokenBuilder().build().createToken(user, { expiresIn: "1h" } as any);

describe("withdrawing Ghana account balances from the mini dashboard", () => {
    let server: Server;
    let base: string;
    let admin: { id: string };
    const call = async (path: string, user: { id: string }, body: unknown) => {
        const fresh = await userRepository.findById(user.id);
        const response = await fetch(`${base}/api/v1${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${tokenFor(fresh)}` },
            body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };

    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        Object.assign(config, { SPOTFLOW_SECRET_KEY: "sk_test_spotflow" });
        admin = await createUser({ email: "boss@tests.solutionpay.co", role: ROLE_MAP.ADMIN } as any);
        server = new App().app.listen(0);
        await new Promise((resolve) => server.once("listening", resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        await stopTestDatabase();
    });

    it("pays each ticked account's whole cedis from its own balance, skips empty ones, and records each", async () => {
        const [ama, kofi] = [await createUser(), await createUser()];
        const [a1] = await exec().insert(receiveAccounts).values({ user: ama.id, currency: "GHS", provider: "spotflow", providerAccountId: "sf-acc-1", accountNumber: "1110001", accountName: "Ama Stores" }).returning();
        const [a2] = await exec().insert(receiveAccounts).values({ user: kofi.id, currency: "GHS", provider: "spotflow", providerAccountId: "sf-acc-2", accountNumber: "1110002", accountName: "Kofi Ltd" }).returning();
        vi.spyOn(spotflowService, "accountBalance").mockImplementation(async (id: string) => (id === "sf-acc-1" ? { balance: 250.75, availableBalance: 250.75 } : { balance: 0, availableBalance: 0 }) as any);
        const transfer = vi.spyOn(spotflowService, "transfer").mockResolvedValue({ reference: "r-1", status: "PENDING" } as any);

        const body = { accounts: [a1.id, a2.id], bank: "SPB-GH-MTN", accountNumber: "0241234567", accountName: "Soolution Technologies", confirm: true };
        // It moves money: Move money only
        const { user: viewer } = await (async () => {
            const role = await adminAccessService.createRole({ name: "Viewer", permissions: ["treasury.moves"] } as any, admin.id);
            return { user: await createUser({ email: "viewer@tests.solutionpay.co", role: ROLE_MAP.ADMIN, adminRoleId: role.id } as any) };
        })();
        expect((await call("/protected/admin/providers/spotflow/sub-accounts/withdraw", viewer, body)).status).toBe(403);
        expect((await call("/protected/admin/providers/spotflow/sub-accounts/withdraw", admin, { ...body, confirm: false })).status).toBe(400);

        const res = await call("/protected/admin/providers/spotflow/sub-accounts/withdraw", admin, body);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ sentCount: 1, sentTotal: 250 });
        expect(res.body.data.results).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: a1.id, amount: 250, status: "sent" }),
            expect.objectContaining({ id: a2.id, status: "skipped" }),
        ]));
        expect(transfer).toHaveBeenCalledTimes(1);
        expect(transfer.mock.calls[0][0]).toMatchObject({ currency: "GHS", amount: 250, bankCode: "SPB-GH-MTN", accountNumber: "0241234567", sourceAccountId: "sf-acc-1" });
        const recorded = await exec().select().from(treasuryTransfers);
        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({ provider: "spotflow", kind: "withdraw", currency: "GHS" });
    });

    it("sends Spotflow the sub-account as source.accountId", async () => {
        vi.restoreAllMocks();
        const request = vi.spyOn(spotflowService as any, "request").mockResolvedValue({ reference: "x" });
        await spotflowService.transfer({ reference: "ref", currency: "GHS", amount: 10, bankCode: "B", accountNumber: "1", accountName: "N", sourceAccountId: "sf-acc-9" });
        expect(request.mock.calls[0][2].body.source).toEqual({ accountId: "sf-acc-9" });
        await spotflowService.transfer({ reference: "ref2", currency: "GHS", amount: 10, bankCode: "B", accountNumber: "1", accountName: "N" });
        expect(request.mock.calls[1][2].body.source).toBeUndefined();
    });
});
