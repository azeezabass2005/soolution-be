import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return { ...actual, default: { ngnPerGhs: vi.fn(async () => 100) } };
});
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendTransactionNotification = vi.fn(async () => undefined);
        notifyAdmins = vi.fn(async () => undefined);
        sendNotification = vi.fn();
        emailService = { sendNotificationEmail: vi.fn() };
    },
}));

import crypto from "crypto";
import { eq } from "drizzle-orm";
import config from "../src/config/env.config";
import spotflowService from "../src/services/spotflow.service";
import TransactionService from "../src/services/transaction.service";
import ghanaAccountService, { displayBankName } from "../src/services/ghana-account.service";
import platformSettingsService from "../src/services/platform-settings.service";
import transactionRepository from "../src/repositories/transaction.repository";
import { exec } from "../src/repositories/utils";
import { receiveAccounts, users } from "../src/db/schema";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { accountBalance, bootstrapLedger, createUser, walletBalance } from "./helpers/fixtures";
import reconciliationService from "../src/services/reconciliation.service";
import { ROLE_MAP, SYSTEM_ACCOUNT_CODES, spotflowCashCode } from "../src/common/constant";

const transactionService = new TransactionService();

const credit = (accountId: string, amount: number, extra: Record<string, unknown> = {}) => ({
    id: crypto.randomUUID(),
    account: { id: accountId, account_number: "1234567890", account_name: "Ama Stores" },
    amount,
    currency: "GHS",
    type: "credit",
    status: "successful",
    source: "virtual_account",
    spotflow_reference: `SPF-CRDT-${crypto.randomUUID()}`,
    sender: { account_name: "KOFI MENSAH", account_number: "0201234567", bank_name: "GCB Bank" },
    ...extra,
});

describe("a customer's own Ghana account number", () => {
    let admin: string;
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        vi.restoreAllMocks();
        Object.assign(config, { SPOTFLOW_SECRET_KEY: "sk_test_spotflow", SPOTFLOW_WEBHOOK_SECRET_KEY: "whsec_dGVzdA==" });
        await resetTestDatabase();
        await bootstrapLedger();
        admin = (await createUser({ role: ROLE_MAP.ADMIN as any })).id;
        // ₦110 per cedi, 1% fee with a ₦50 minimum
        await platformSettingsService.updateSettings({ operations: { ghanaAccount: { rate: 110, fee: { percent: 1, min: 50 } } } } as any, admin);
    });

    const opens = (id: string, accountNumber: string, name: string) =>
        vi.spyOn(spotflowService, "createStaticAccount").mockResolvedValueOnce({ id, accountNumber, accountName: name, currency: "GHS", status: "active", accountDetails: { accountName: name, accountNumber, bankName: "Test Bank Ghana" } });

    it("anyone can ask for it with their purpose, where they sell, what and their industry; an admin approves or rejects", async () => {
        const plain = await createUser();
        const ask = { purpose: "Receiving payments from my customers in Ghana", website: "https://ama.example", products: "Shea butter and soaps", industry: "Beauty, Cosmetics & Personal Care" };
        // Their website or a social handle, a listed purpose and industry, and what they sell
        await expect(ghanaAccountService.requestAccess(plain, { ...ask, website: "" })).rejects.toMatchObject({ response_code: 400 });
        await expect(ghanaAccountService.requestAccess(plain, { ...ask, industry: "Space mining" })).rejects.toMatchObject({ response_code: 400 });
        await expect(ghanaAccountService.requestAccess(plain, { ...ask, purpose: "Because" })).rejects.toMatchObject({ response_code: 400 });
        const first = await ghanaAccountService.requestAccess(plain, ask);
        expect(first).toMatchObject({ status: "pending", products: "Shea butter and soaps" });
        // One waiting at a time
        await expect(ghanaAccountService.requestAccess(plain, { ...ask, website: null, socialHandle: "@ama" })).rejects.toMatchObject({ response_code: 409 });
        expect(await ghanaAccountService.status(plain)).toMatchObject({ allowed: false, accessRequest: { status: "pending" } });
        expect((await ghanaAccountService.overview()).accessRequests[0]).toMatchObject({ status: "pending", user: { email: plain.email } });

        // Rejected with a note they see; then they can ask again
        await expect(ghanaAccountService.decideAccess(first.id, false, admin, "")).rejects.toMatchObject({ response_code: 400 });
        await ghanaAccountService.decideAccess(first.id, false, admin, "Add your business page");
        expect(await ghanaAccountService.status(plain)).toMatchObject({ allowed: false, accessRequest: { status: "rejected", note: "Add your business page" } });
        const second = await ghanaAccountService.requestAccess(plain, { ...ask, socialHandle: "@amastores" });

        // Approved: it's turned on for them, once
        await ghanaAccountService.decideAccess(second.id, true, admin);
        await expect(ghanaAccountService.decideAccess(second.id, true, admin)).rejects.toMatchObject({ response_code: 409 });
        const [approved] = await exec().select().from(users).where(eq(users.id, plain.id));
        expect(await ghanaAccountService.status(approved as any)).toMatchObject({ allowed: true });
        await expect(ghanaAccountService.requestAccess(approved as any, ask)).rejects.toMatchObject({ response_code: 409 });
    });

    it("is for beta users and the users it's turned on for", async () => {
        const plain = await createUser();
        expect(await ghanaAccountService.status(plain)).toMatchObject({ allowed: false, accessRequest: null });
        await expect(ghanaAccountService.create(plain, "Ama Stores")).rejects.toMatchObject({ response_code: 403 });

        const beta = await createUser({ betaTester: true } as any);
        expect(await ghanaAccountService.status(beta)).toMatchObject({ allowed: true, available: true, account: null, rate: 110 });

        await ghanaAccountService.grant(plain.email, true, admin);
        const [granted] = await exec().select().from(users).where(eq(users.id, plain.id));
        expect(granted.featureGrants).toEqual(["ghana_account"]);
        expect(await ghanaAccountService.status(granted as any)).toMatchObject({ allowed: true });
        // Granting twice keeps one; turning it off removes it
        await ghanaAccountService.grant(plain.email, true, admin);
        await ghanaAccountService.grant(plain.email, false, admin);
        const [off] = await exec().select().from(users).where(eq(users.id, plain.id));
        expect(off.featureGrants).toEqual([]);
    });

    it("opens the account with the chosen name, once", async () => {
        const user = await createUser({ betaTester: true } as any);
        opens("sf-acc-1", "7700000001", "Ama Stores");
        const account = await ghanaAccountService.create(user, "  Ama   Stores ");
        // Payments sweep into our main GHS balance on their own
        expect(spotflowService.createStaticAccount).toHaveBeenCalledWith("GHS", "Ama Stores", { autoSweep: true });
        expect(account).toMatchObject({ accountNumber: "7700000001", accountName: "Ama Stores", bankName: "Test Bank Ghana" });
        expect(account).not.toHaveProperty("providerAccountId");
        await expect(ghanaAccountService.create(user, "Another Name")).rejects.toMatchObject({ response_code: 409 });
        await expect(ghanaAccountService.create(await createUser({ betaTester: true } as any), "x")).rejects.toMatchObject({ response_code: 400 });
    });

    it("says Affinity is a savings and loans company", () => {
        expect(displayBankName("Affinity Bank")).toBe("Affinity Bank (Savings & Loans)");
        expect(displayBankName("AFFINITY GHANA SAVINGS AND LOANS")).toBe("AFFINITY GHANA SAVINGS AND LOANS");
        expect(displayBankName("GCB Bank")).toBe("GCB Bank");
        expect(displayBankName("")).toBeNull();
    });

    it("isn't offered until a rate is set", async () => {
        await platformSettingsService.updateSettings({ operations: { ghanaAccount: { rate: 0 } } } as any, admin);
        const user = await createUser({ betaTester: true } as any);
        expect(await ghanaAccountService.status(user)).toMatchObject({ allowed: true, available: false });
        await expect(ghanaAccountService.create(user, "Ama Stores")).rejects.toMatchObject({ response_code: 503 });
    });

    it("credits the naira wallet at the admin's rate less the fee, in the normal history, once per payment", async () => {
        const user = await createUser({ betaTester: true } as any);
        opens("sf-acc-2", "7700000002", "Ama Stores");
        await ghanaAccountService.create(user, "Ama Stores");

        // 100 GHS × ₦110 = ₦11,000; 1% = ₦110 fee
        const event = credit("sf-acc-2", 100);
        await Promise.all([1, 2, 3].map(() => transactionService.handleSpotflowCredit(event)));
        expect(await transactionService.handleSpotflowCredit(event)).toEqual({ outcome: "ignored", note: "already credited" });
        expect(await walletBalance(user.id)).toBe(10_890);
        expect(await accountBalance(spotflowCashCode("GHS"))).toBe(11_000);
        expect(await accountBalance(SYSTEM_ACCOUNT_CODES.FEES_NGN)).toBe(110);

        // A small one: the ₦50 minimum fee
        expect(await transactionService.handleSpotflowCredit(credit("sf-acc-2", 2))).toEqual({ outcome: "credited" });
        expect(await walletBalance(user.id)).toBe(10_890 + 170);

        const history = await transactionRepository.paginateHistory({ user: user.id }, { page: 1, limit: 10 });
        const receive: any = history.data.find((t: any) => Number(t.amount) === 100);
        expect(receive).toMatchObject({ status: "completed", fromCurrency: "GHS", currency: "NGN", lockedRate: 110 });
        expect(receive.details).toMatchObject({ fromAmount: 10_890, feeAmount: 110, accountName: "KOFI MENSAH", bankName: "GCB Bank" });
        expect(receive.payer).toMatchObject({ name: "KOFI MENSAH" });
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("credits payments the webhook missed, from Spotflow's own list, once", async () => {
        const user = await createUser({ betaTester: true } as any);
        opens("sf-acc-sync", "7700000009", "Ama Stores");
        await ghanaAccountService.create(user, "Ama Stores");
        const listed = {
            transactions: [
                { spotflowReference: "SF-REF-MISSED", amount: 100, currency: "GHS", type: "credit", status: "successful", sender: { name: "KOFI MENSAH", bank: "GCB Bank" } },
                { spotflowReference: "SF-REF-PENDING", amount: 50, currency: "GHS", type: "credit", status: "pending" },
                { spotflowReference: "SF-REF-OUT", amount: 20, currency: "GHS", type: "debit", status: "successful" },
            ],
        };
        vi.spyOn(spotflowService, "listTransactions").mockResolvedValue(listed as any);
        expect(await transactionService.syncGhanaAccountCredits("sf-acc-sync")).toEqual({ checked: 1, credited: 1 });
        expect(await walletBalance(user.id)).toBe(10_890);
        // Again, and the webhook arriving late: still once
        expect((await transactionService.syncGhanaAccountCredits()).credited).toBe(0);
        expect(await transactionService.handleSpotflowCredit({ ...credit("sf-acc-sync", 100), spotflow_reference: "SF-REF-MISSED" })).toMatchObject({ outcome: "ignored" });
        expect(await walletBalance(user.id)).toBe(10_890);
        expect((await reconciliationService.runFullReconciliation()).status).toBe("clean");
    });

    it("still credits the customer if they've lost access since, and ignores credits that aren't successful", async () => {
        const user = await createUser();
        await ghanaAccountService.grant(user.email, true, admin);
        opens("sf-acc-3", "7700000003", "Kojo Ventures");
        const [withGrant] = await exec().select().from(users).where(eq(users.id, user.id));
        await ghanaAccountService.create(withGrant as any, "Kojo Ventures");
        await ghanaAccountService.grant(user.email, false, admin);

        expect(await transactionService.handleSpotflowCredit(credit("sf-acc-3", 10, { status: "pending" }))).toMatchObject({ outcome: "ignored" });
        expect(await transactionService.handleSpotflowCredit(credit("sf-acc-3", 10))).toEqual({ outcome: "credited" });
        // ₦1,100 less the ₦50 minimum
        expect(await walletBalance(user.id)).toBe(1_050);
    });

    it("renames by request: an admin approves, a new account replaces the old, and the old number still pays the customer", async () => {
        const user = await createUser({ betaTester: true } as any);
        opens("sf-acc-4", "7700000004", "Ama Stores");
        await ghanaAccountService.create(user, "Ama Stores");

        await expect(ghanaAccountService.requestNameChange(user, "Ama Stores Ltd", "")).rejects.toMatchObject({ response_code: 400 });
        const request = await ghanaAccountService.requestNameChange(user, "Ama Stores Ltd", "We registered the business");
        await expect(ghanaAccountService.requestNameChange(user, "Ama Ltd", "Changed my mind")).rejects.toMatchObject({ response_code: 409 });
        expect((await ghanaAccountService.status(user)).nameRequest).toMatchObject({ status: "pending", requestedName: "Ama Stores Ltd" });

        // A rejection needs a reason
        await expect(ghanaAccountService.decide(request.id, false, admin, "")).rejects.toMatchObject({ response_code: 400 });
        opens("sf-acc-5", "7700000005", "Ama Stores Ltd");
        const { account } = await ghanaAccountService.decide(request.id, true, admin);
        expect(account).toMatchObject({ accountNumber: "7700000005", accountName: "Ama Stores Ltd" });
        await expect(ghanaAccountService.decide(request.id, true, admin)).rejects.toMatchObject({ response_code: 409 });

        const rows = await exec().select().from(receiveAccounts).where(eq(receiveAccounts.user, user.id));
        expect(rows.map((r) => [r.accountNumber, r.status]).sort()).toEqual([["7700000004", "replaced"], ["7700000005", "active"]]);
        expect((await ghanaAccountService.status(user)).account).toMatchObject({ accountNumber: "7700000005" });

        // A payer using the old number
        expect(await transactionService.handleSpotflowCredit(credit("sf-acc-4", 10))).toEqual({ outcome: "credited" });
        expect(await walletBalance(user.id)).toBe(1_050);
    });

    it("keeps the request pending when the new account can't be opened", async () => {
        const user = await createUser({ betaTester: true } as any);
        opens("sf-acc-6", "7700000006", "Ama Stores");
        await ghanaAccountService.create(user, "Ama Stores");
        const request = await ghanaAccountService.requestNameChange(user, "Ama Stores Ltd", "We registered the business");
        vi.spyOn(spotflowService, "createStaticAccount").mockRejectedValueOnce(new Error("down"));
        await expect(ghanaAccountService.decide(request.id, true, admin)).rejects.toMatchObject({ response_code: 503 });
        expect((await ghanaAccountService.status(user)).nameRequest).toMatchObject({ status: "pending" });
    });
    it("fetches the account by id when Spotflow's create reply has no number (27 Dec)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        try {
            const user = await createUser({ betaTester: true } as any);
            vi.spyOn(spotflowService, "createStaticAccount").mockResolvedValueOnce({ id: "sf-acc-9", accountName: "Kofi Ventures", currency: "GHS", status: "active" });
            const lookup = vi.spyOn(spotflowService, "getStaticAccount")
                .mockResolvedValueOnce({ id: "sf-acc-9", status: "active" })
                .mockResolvedValueOnce({ id: "sf-acc-9", accountNumber: "7700000009", accountDetails: { accountName: "Kofi Ventures", accountNumber: "7700000009", bankName: "Test Bank Ghana" } });
            const opening = ghanaAccountService.create(user, "Kofi Ventures");
            await vi.runAllTimersAsync();
            const account: any = await opening;
            expect(lookup).toHaveBeenCalledTimes(2);
            expect(JSON.stringify(account)).toContain("7700000009");
        } finally {
            vi.useRealTimers();
        }
    });
});
