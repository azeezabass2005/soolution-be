import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "net";
import type { Server } from "http";

const sentEmails = vi.hoisted(() => [] as Array<{ to: string; data: any }>);

vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        emailService = {
            sendNotificationEmail: vi.fn(async (to: string, data: any) => { sentEmails.push({ to, data }); }),
            sendWelcomeEmail: vi.fn(async () => undefined),
            verifyConnection: vi.fn(async () => true),
        };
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
import adminAccessService from "../src/services/admin-access.service";
import userRepository from "../src/repositories/user.repository";

const tokenFor = (user: { id: string; email: string; role?: number }) =>
    new TokenBuilder().build().createToken(user as any, { expiresIn: "1h" } as any);

describe("admin roles and permissions", () => {
    let server: Server;
    let base: string;
    let superAdmin: { id: string; email: string };

    const call = async (method: string, path: string, user?: { id: string; email: string }, body?: unknown) => {
        const fresh = user ? await userRepository.findById(user.id) : undefined;
        const response = await fetch(`${base}/api/v1${path}`, {
            method,
            headers: { "content-type": "application/json", ...(fresh ? { authorization: `Bearer ${tokenFor(fresh)}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };

    /** A staff account with a new role holding `permissions` */
    const staffWith = async (name: string, permissions: string[]) => {
        const role = await adminAccessService.createRole({ name, permissions }, superAdmin.id);
        const user = await createUser({ email: `${name.toLowerCase().replace(/\W+/g, "-")}@tests.solutionpay.co`, role: ROLE_MAP.ADMIN, adminRoleId: role.id } as any);
        return { user, role };
    };

    beforeAll(async () => {
        await startTestDatabase();
        await bootstrapLedger();
        superAdmin = await createUser({ email: "boss@tests.solutionpay.co", role: ROLE_MAP.ADMIN } as any);
        const app = new App();
        server = app.app.listen(0);
        await new Promise((resolve) => server.once("listening", resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        await stopTestDatabase();
    });

    it("works out access: users none, admins without a role everything, staff their role's", async () => {
        const user = await createUser();
        expect((await adminAccessService.accessFor(user)).permissions).toEqual([]);
        const boss = await adminAccessService.accessFor(await userRepository.findById(superAdmin.id));
        expect(boss.superAdmin).toBe(true);
        expect(boss.permissions).toContain("profit_balances");

        // A super admin can give any permission (made-up ones are dropped)
        const { user: staff, role } = await staffWith("Support desk", ["support", "users.directory", "profit_balances", "roles", "nonsense"]);
        expect(role.permissions).toEqual(["profit_balances", "users.directory", "support", "roles"]);
        const access = await adminAccessService.accessFor(staff);
        expect(access).toMatchObject({ superAdmin: false, role: { id: role.id, name: "Support desk" } });
        expect(access.permissions).toEqual(["profit_balances", "users.directory", "support", "roles"]);
    });

    it("staff with Team & Roles can't give more than they have, or touch a super admin", async () => {
        const { user: manager } = await staffWith("Team lead", ["roles", "support"]);
        // Only what they hold themselves
        await expect(adminAccessService.createRole({ name: "Too much", permissions: ["support", "technical"] }, manager.id)).rejects.toMatchObject({ response_code: 403 });
        const ok = await adminAccessService.createRole({ name: "Support only", permissions: ["support"] }, manager.id);
        expect(ok.permissions).toEqual(["support"]);
        // No super admins, and super admins are out of reach
        await expect(adminAccessService.invite({ email: "x@tests.solutionpay.co", role: "super_admin" }, manager.id)).rejects.toMatchObject({ response_code: 403 });
        await expect(adminAccessService.changeRole(superAdmin.id, { role: ok.id }, manager.id)).rejects.toMatchObject({ response_code: 403 });
        await expect(adminAccessService.removeFromTeam(superAdmin.id, manager.id)).rejects.toMatchObject({ response_code: 403 });
    });

    it("lets staff reach only what their role covers, and keeps everything else super admin only", async () => {
        const { user: cs } = await staffWith("Customer support", ["dashboard", "users.directory"]);
        // Allowed by the role
        expect((await call("GET", "/protected/dashboard", cs)).status).toBe(200);
        expect((await call("GET", "/protected/users", cs)).status).toBe(200);
        // Not in the role
        expect((await call("GET", "/protected/transactions/history-admin", cs)).status).toBe(403);
        expect((await call("GET", "/protected/admin/platform-settings", cs)).status).toBe(403);
        expect((await call("GET", "/protected/kyc", cs)).status).toBe(403);
        // Not in the role either: technical pages, profit, roles
        expect((await call("GET", "/protected/admin/ledger/accounts", cs)).status).toBe(403);
        expect((await call("GET", "/protected/admin/insights/profit", cs)).status).toBe(403);
        expect((await call("GET", "/protected/admin/team/roles", cs)).status).toBe(403);
        // A normal user gets none of it
        const user = await createUser();
        expect((await call("GET", "/protected/dashboard", user)).status).toBe(403);
        // The super admin gets all of it
        expect((await call("GET", "/protected/admin/team/roles", superAdmin)).status).toBe(200);
        expect((await call("GET", "/protected/transactions/history-admin", superAdmin)).status).toBe(200);
    });

    it("opens Positions & Revenue, the Technical pages and Conversions to roles that have them, keeping money-moving actions back", async () => {
        const { user: finance } = await staffWith("Finance", ["profit_balances"]);
        expect((await call("GET", "/protected/admin/insights/profit", finance)).status).toBe(200);
        expect((await call("GET", "/protected/admin/insights/balances", finance)).status).toBe(200);
        expect((await call("GET", "/protected/admin/ledger/accounts", finance)).status).toBe(403);

        const { user: engineer } = await staffWith("Engineer", ["technical"]);
        for (const path of ["/protected/admin/ledger/accounts", "/protected/admin/reconciliation/reports", "/protected/admin/webhooks", "/protected/admin/suspense"]) {
            expect((await call("GET", path, engineer)).status, path).toBe(200);
        }
        // Replaying a webhook or attributing a payment can credit a wallet: super admins only
        expect((await call("POST", "/protected/admin/webhooks/00000000-0000-0000-0000-000000000000/replay", engineer)).status).toBe(403);
        expect((await call("POST", "/protected/admin/suspense/00000000-0000-0000-0000-000000000000/attribute", engineer, {})).status).toBe(403);
        expect((await call("GET", "/protected/admin/insights/profit", engineer)).status).toBe(403);

        const { user: treasury } = await staffWith("Treasury viewer", ["treasury.moves"]);
        expect((await call("GET", "/protected/admin/conversions", treasury)).status).toBe(200);
        // Converting or releasing moves money: needs Move money
        expect((await call("POST", "/protected/admin/conversions/00000000-0000-0000-0000-000000000000/release", treasury)).status).toBe(403);
    });

    it("hides the parts of a response a role doesn't cover", async () => {
        const { user: cs } = await staffWith("Front desk", ["dashboard", "users.directory"]);
        const customer = await createUser({ firstName: "Ifeoma" });

        // Dashboard: counts but no amounts or recent transactions
        const dash = await call("GET", "/protected/dashboard", cs);
        expect(dash.body.data.totalUsers).toBeGreaterThan(0);
        expect(dash.body.data.totalAmountCompleted).toBeUndefined();
        expect(dash.body.data.recentTransactions).toEqual([]);

        // A user's profile: only the base details
        const overview = (await call("GET", `/protected/users/${customer.id}/overview`, cs)).body.data;
        expect(overview.user.firstName).toBe("Ifeoma");
        expect(overview.user.identityStatus).toBeUndefined();
        expect(overview.user.freeze).toBeUndefined();
        expect(overview).toMatchObject({ kyc: null, stats: null, wallets: null, duplicates: null, transactions: null, walletEntries: null });

        // The directory: no money columns, no repeat sign-ups, no held-in-wallets total
        const list = (await call("GET", "/protected/users", cs)).body.data;
        const row = list.users.find((u: any) => u.id === customer.id);
        expect(row.stats).toBeNull();
        expect(row.duplicateCount).toBeUndefined();
        expect(list.summary.heldNgn).toBeUndefined();

        // Account controls and daily limits need their own permissions
        expect((await call("PATCH", `/protected/users/${customer.id}/controls`, cs, { status: "suspended" })).status).toBe(403);
        expect((await call("PATCH", `/protected/users/${customer.id}/controls`, cs, { dailyLimitOverrideNgn: 5 })).status).toBe(403);
        // Only a super admin changes who's an admin
        expect((await call("PATCH", `/protected/users/${customer.id}`, cs, { role: "ADMIN" })).status).toBe(403);
    });

    it("lets a role with transactions-in-a-profile see one user's transactions, not everyone's", async () => {
        const { user: viewer } = await staffWith("Profile viewer", ["users.directory", "users.transactions"]);
        const customer = await createUser();
        expect((await call("GET", `/protected/transactions/history-admin?user=${customer.id}`, viewer)).status).toBe(200);
        expect((await call("GET", "/protected/transactions/history-admin", viewer)).status).toBe(403);
    });

    it("checks each part of the platform settings against its own permission", async () => {
        const { user: pricing } = await staffWith("Pricing desk", ["pricing.daily_limits"]);
        expect((await call("GET", "/protected/admin/platform-settings", pricing)).status).toBe(200);
        expect((await call("PUT", "/protected/admin/platform-settings", pricing, { tierDailyLimitNgn: { tier1: 1_000_000 } })).status).toBe(200);
        expect((await call("PUT", "/protected/admin/platform-settings", pricing, { operations: { pause: { payments: true } } })).status).toBe(403);
        expect((await call("PUT", "/protected/admin/platform-settings", pricing, { operations: { manual: { open: "09:00" } } })).status).toBe(403);
    });

    it("applies a role change at once, and refuses to delete a role people still have", async () => {
        const { user: staff, role } = await staffWith("Compliance", ["dashboard"]);
        expect((await call("GET", "/protected/kyc", staff)).status).toBe(403);
        await adminAccessService.updateRole(role.id, { name: "Compliance", permissions: ["dashboard", "kyc"] }, superAdmin.id);
        expect((await call("GET", "/protected/kyc", staff)).status).toBe(200);

        await expect(adminAccessService.deleteRole(role.id, superAdmin.id)).rejects.toMatchObject({ response_code: 409 });
        await adminAccessService.removeFromTeam(staff.id, superAdmin.id);
        expect((await userRepository.findById(staff.id))).toMatchObject({ role: ROLE_MAP.USER });
        expect(await adminAccessService.deleteRole(role.id, superAdmin.id)).toEqual({ id: role.id });
    });

    it("logs Treasury Ops reads, searches the log, and gives every admin their own (Monitoring)", async () => {
        const { user: staff } = await staffWith("Treasury desk", ["treasury.moves"]);
        expect((await call("GET", "/protected/admin/money-moves", staff)).status).toBe(200);
        // Liquidity Flow without "Move money": can look at the accounts, can't move money
        expect((await call("POST", "/protected/admin/providers/fincra/convert", staff, { source: "NGN", destination: "USD", amount: 10, confirm: true })).status).toBe(403);
        // Not Team & Roles: only their own activity and sign-ins
        expect((await call("GET", "/protected/admin/team/activity", staff)).status).toBe(403);
        expect((await call("GET", "/protected/admin/team/me/sessions", staff)).status).toBe(200);
        await new Promise((r) => setTimeout(r, 150));
        const mine = await call("GET", "/protected/admin/team/me/activity?q=liquidity", staff);
        expect(mine.status).toBe(200);
        expect(mine.body.data.items.map((i: any) => i.action)).toContain("Treasury · viewed Liquidity Flow");
        expect(mine.body.data.items.every((i: any) => i.admin.id === staff.id)).toBe(true);
        const none = await call("GET", "/protected/admin/team/me/activity?q=nothing-like-this", staff);
        expect(none.body.data.items).toEqual([]);
        // The super admin searches everyone's
        const all = await call("GET", "/protected/admin/team/activity?q=Treasury", superAdmin);
        expect(all.body.data.items.some((i: any) => i.admin.id === staff.id)).toBe(true);
    });

    it("never leaves the team without a super admin, and nobody changes their own access", async () => {
        await expect(adminAccessService.removeFromTeam(superAdmin.id, superAdmin.id)).rejects.toMatchObject({ response_code: 400 });
        const { role } = await staffWith("Treasury", ["dashboard"]);
        const second = await createUser({ email: "second-boss@tests.solutionpay.co", role: ROLE_MAP.ADMIN } as any);
        // Two super admins: one can move the other to a role
        await adminAccessService.changeRole(second.id, { role: role.id }, superAdmin.id);
        expect((await adminAccessService.accessFor(await userRepository.findById(second.id))).superAdmin).toBe(false);
        // Back to one: staff can't demote the super admin, and the super admin can't demote themselves
        await expect(adminAccessService.changeRole(superAdmin.id, { role: role.id }, second.id)).rejects.toMatchObject({ response_code: 403 });
        await expect(adminAccessService.changeRole(superAdmin.id, { role: role.id }, superAdmin.id)).rejects.toMatchObject({ response_code: 400 });
    });

    it("invites by email: the invited account joins with the role, nobody else can use the link", async () => {
        const { role } = await staffWith("Accountant", ["dashboard", "profit_balances"]);
        const invited = await createUser({ email: "new.hire@tests.solutionpay.co" });
        const stranger = await createUser({ email: "someone.else@tests.solutionpay.co" });

        const invite = await adminAccessService.invite({ email: "New.Hire@tests.solutionpay.co", role: role.id }, superAdmin.id);
        expect(sentEmails.at(-1)).toMatchObject({ to: "new.hire@tests.solutionpay.co", data: { buttonText: "Accept invitation" } });
        const token = invite.link.split("/admin-invite/")[1];

        // The public page shows the role and a masked email only
        const described = await call("GET", `/public/admin-invites/${token}`);
        expect(described.body.data).toMatchObject({ roleName: "Accountant", superAdmin: false });
        expect(described.body.data.email).toMatch(/^ne•+@tests\.solutionpay\.co$/);

        expect((await call("POST", `/protected/admin-invites/${token}/accept`, stranger)).status).toBe(403);
        const accepted = await call("POST", `/protected/admin-invites/${token}/accept`, invited);
        expect(accepted.status).toBe(200);
        const joined = await userRepository.findById(invited.id);
        expect(joined).toMatchObject({ role: ROLE_MAP.ADMIN, adminRoleId: role.id });
        // Used once only
        expect((await call("POST", `/protected/admin-invites/${token}/accept`, invited)).status).toBe(409);
        expect((await call("GET", `/public/admin-invites/not-a-real-token-at-all-xxxxxxxx`)).status).toBe(404);
    });

    it("lets someone without an account create a team account from the invitation, with no customer onboarding", async () => {
        const { role } = await staffWith("Invited treasury", ["dashboard", "profit_balances"]);
        const invite = await adminAccessService.invite({ email: "fresh.staff@tests.solutionpay.co", role: role.id }, superAdmin.id);
        const token = invite.link.split("/admin-invite/")[1];

        const weak = await call("POST", `/public/admin-invites/${token}/register`, undefined, { firstName: "Tobi", lastName: "Ade", password: "password" });
        expect(weak.status).toBe(400);
        const created = await call("POST", `/public/admin-invites/${token}/register`, undefined, { firstName: "Tobi", lastName: "Ade", password: "Gr33n-Plantain!77" });
        expect(created.status).toBe(201);
        expect(created.body.data).toMatchObject({ email: "fresh.staff@tests.solutionpay.co", superAdmin: false });
        const account = await userRepository.findByEmail("fresh.staff@tests.solutionpay.co");
        expect(account).toMatchObject({ role: ROLE_MAP.ADMIN, adminRoleId: role.id, isVerified: true, isCompleted: true, firstName: "Tobi" });
        // Used up
        expect((await call("POST", `/public/admin-invites/${token}/register`, undefined, { firstName: "Tobi", lastName: "Ade", password: "Gr33n-Plantain!77" })).status).toBe(409);

        // Already has an account: told to sign in and accept instead
        await createUser({ email: "has.account@tests.solutionpay.co" });
        const second = await adminAccessService.invite({ email: "has.account@tests.solutionpay.co", role: role.id }, superAdmin.id);
        const other = await call("POST", `/public/admin-invites/${second.link.split("/admin-invite/")[1]}/register`, undefined, { firstName: "Has", lastName: "Account", password: "Gr33n-Plantain!77" });
        expect(other.status).toBe(409);
        expect(other.body.message).toContain("Sign in to accept");
    });

    it("logs every change an admin makes (secrets removed), and shows super admins where admins are signed in", async () => {
        const { exec } = await import("../src/repositories/utils");
        const { refreshTokens } = await import("../src/db/schema");
        const { user: agent } = await staffWith("Logged agent", ["support"]);

        // A change and a read: only the change is logged, with the password removed
        await call("POST", "/protected/admin/team/roles", superAdmin, { name: "Logged role", permissions: ["support"], password: "hunter2-secret" });
        await call("GET", "/protected/admin/team/roles", superAdmin);
        await new Promise((r) => setTimeout(r, 150));
        const log = (await call("GET", `/protected/admin/team/activity?adminId=${superAdmin.id}`, superAdmin)).body.data;
        const entry = log.items.find((i: any) => i.action === "Created a role");
        expect(entry).toMatchObject({ method: "POST", ok: true, body: { name: "Logged role", password: "[removed]" } });
        expect(log.items.some((i: any) => i.method === "GET")).toBe(false);
        // Staff can't read it
        expect((await call("GET", "/protected/admin/team/activity", agent)).status).toBe(403);

        // Two live sessions for the agent, one used up
        const soon = new Date(Date.now() + 3600_000);
        await exec().insert(refreshTokens).values([
            { userId: agent.id, token: "t-live-1", expiresAt: soon, userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537", ipAddress: "102.89.1.1" },
            { userId: agent.id, token: "t-live-2", expiresAt: soon, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17) Safari/604", ipAddress: "41.58.2.2" },
            { userId: agent.id, token: "t-used", expiresAt: soon, isRevoked: true, ipAddress: "1.1.1.1" },
        ] as any);
        const people = (await call("GET", "/protected/admin/team/sessions", superAdmin)).body.data;
        const mine = people.find((p: any) => p.id === agent.id);
        expect(mine).toMatchObject({ devices: 2, ipAddresses: 2 });
        expect(mine.sessions.map((x: any) => x.device).sort()).toEqual(["Chrome on Windows", "Safari on iPhone"]);

        expect((await call("POST", `/protected/admin/team/sessions/${agent.id}/sign-out`, superAdmin)).status).toBe(200);
        const after = (await call("GET", "/protected/admin/team/sessions", superAdmin)).body.data.find((p: any) => p.id === agent.id);
        expect(after.sessions).toEqual([]);
    });

    it("shows a user's payment links to staff whose role includes them, and nobody else", async () => {
        const { exec } = await import("../src/repositories/utils");
        const { paymentLinks, transactions } = await import("../src/db/schema");
        const owner = await createUser({ email: "links.owner@tests.solutionpay.co" });
        const [link] = await exec().insert(paymentLinks).values({ user: owner.id, slug: "adminView001", currency: "KES", title: "Shoes", amount: 1500 } as any).returning();
        await exec().insert(transactions).values({ user: owner.id, reference: "LINKPAY-1", amount: 1500, currency: "NGN", fromCurrency: "KES", detailType: "yellowcard" as any, status: "completed" as any, paymentLink: link.id });

        const { user: viewer } = await staffWith("Links viewer", ["users.directory", "users.payment_links"]);
        const { user: other } = await staffWith("No links", ["users.directory"]);
        const seen = await call("GET", `/protected/users/${owner.id}/payment-links`, viewer);
        expect(seen.status).toBe(200);
        expect(seen.body.data.links).toMatchObject([{ slug: "adminView001", title: "Shoes", currency: "KES", status: "active", paymentsCount: 1, totalPaid: 1500 }]);
        expect((await call("GET", `/protected/users/${owner.id}/payment-links`, other)).status).toBe(403);
    });

    it("tells the app what an admin can do on /users/current", async () => {
        const { user: staff } = await staffWith("Ops", ["dashboard", "transactions"]);
        const me = (await call("GET", "/protected/users/current", staff)).body.data.user;
        expect(me.access).toMatchObject({ superAdmin: false, permissions: ["dashboard", "transactions"], role: { name: "Ops" } });
        const boss = (await call("GET", "/protected/users/current", superAdmin)).body.data.user;
        expect(boss.access.superAdmin).toBe(true);
        const user = (await call("GET", "/protected/users/current", await createUser())).body.data.user;
        expect(user.access).toBeNull();
    });
});
