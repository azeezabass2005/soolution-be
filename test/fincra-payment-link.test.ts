import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Fincra is mocked (its pure helpers are real); 1 GHS = ₦100, no markup, 1.5% fee
vi.mock("../src/services/fincra.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/fincra.service")>();
    return {
        ...actual,
        default: {
            ngnPerGhs: vi.fn(async () => 100),
            // Fincra's cost for the exact amount: ₦99/GHS plus a ₦0.50/GHS fee
            quote: vi.fn(async (q: any) => ({ reference: "q-1", sourceAmount: q.amount * 99, destinationAmount: q.amount, amountToCharge: q.amount * 99.5 })),
            ghsMobileMoneyCode: vi.fn(async (network: string) => (network === "MTN" ? "MTN" : "AIRTEL")),
            listBanks: vi.fn(async () => [{ code: "GH-ACCESS", name: "Access Bank Ghana", swiftCode: "ABNGGHAC" }]),
            createPayout: vi.fn(),
            getPayout: vi.fn(async () => null),
            createCheckout: vi.fn(),
            getCheckout: vi.fn(),
            directCharge: vi.fn(),
            authorizeCharge: vi.fn(),
            getChargeByReference: vi.fn(),
            convert: vi.fn(),
            getConversion: vi.fn(),
            getBalances: vi.fn(async () => { throw new Error("balances unavailable"); }),
        },
    };
});
// YellowCard isn't part of these tests: no live calls (the rates feed also prices its currencies)
vi.mock("../src/services/yellowcard.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/services/yellowcard.service")>();
    return {
        ...actual,
        default: {
            ...(actual as any).default,
            getRates: vi.fn(async () => ({ rates: [] })),
            getImpliedRate: vi.fn(async () => { throw new Error("YellowCard isn't used here"); }),
        },
    };
});

vi.mock("../src/services/transaction-limit.service", () => ({
    default: {
        assertAllowed: vi.fn(async () => ({ ngnValue: 10_000 })),
        assertCanTransact: vi.fn(async () => undefined),
        check: vi.fn(async () => ({ allowed: true, ngnValue: 10_000 })),
        withUserLock: vi.fn(async (_userId: string, fn: () => Promise<unknown>) => fn()),
    },
}));
vi.mock("../src/services/provider-rate.service", async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, default: { ...actual.default,
        limits: vi.fn(async () => ({ min: 1, max: 10_000_000 })),
        assertWithinLimits: vi.fn(async () => undefined),
        price: vi.fn(async (_d: string, _c: string, amount: number) => ({ userRate: 2, subtotalNgn: amount * 2, totalNgn: amount * 2 - 10, feeAmount: 10, feePercent: 0, providerFee: 5 })),
    } };
});
vi.mock("../src/utils/notification.utils", () => ({
    default: class {
        sendTransactionNotification = vi.fn();
        notifyAdmins = vi.fn();
        sendNotification = vi.fn();
        emailService = { sendNotificationEmail: vi.fn() };
    },
}));

import fincraService from "../src/services/fincra.service";
import paymentLinkService from "../src/services/payment-link.service";
import platformSettingsService from "../src/services/platform-settings.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { createUser } from "./helpers/fixtures";
import { ROLE_MAP } from "../src/common/constant";
import { intlPhone } from "../src/common/payment-link.constants";
import { customerReason } from "../src/utils/customer-reason.utils";
import ExchangeRateService from "../src/services/exchange-rate.service";

const fincra = fincraService as any;

describe("payment links paid on Fincra's page (XOF, KES, XAF…)", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(resetTestDatabase);

    const linkFor = async (currency: string, country: string | null) => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const key = country ? `receive:${currency}-${country}` : `receive:${currency}`;
        await platformSettingsService.updateSettings({ operations: { routes: { [key]: { main: "fincra" } } } } as any, admin.id);
        const owner = await createUser();
        return paymentLinkService.create(owner.id, { currency, amount: 5000, usage: "reusable", ...(country ? { country } : {}) } as any);
    };

    for (const [currency, country] of [["XOF", "CI"], ["KES", null], ["XAF", "CM"]] as const) {
        it(`${currency}${country ? ` (${country})` : ""}: an edited link charges the new amount, asks for the new details, and is reusable`, async () => {
            const link: any = await linkFor(currency, country);
            expect(link.usage).toBe("reusable");
            const { default: links } = await import("../src/repositories/payment-link.repository");
            const stored = await links.findBySlug(link.slug);
            await expect(paymentLinkService.update(stored!.user, link.id, { amount: 7000.5 })).rejects.toMatchObject({ response_code: 400 });
            const edited: any = await paymentLinkService.update(stored!.user, link.id, { amount: 7000, title: "New price", collect: ["phone", "email"] });
            expect(edited).toMatchObject({ amount: 7000, title: "New price", collect: ["phone"], currency, country: country ?? null });
            expect(await paymentLinkService.getPublic(link.slug)).toMatchObject({ amount: 7000, collect: ["phone"] });
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/x", reference: "fcr-2" });
            const pay = { method: "checkout", momoNetwork: "mtn", momoName: "Ama Payer", momoNumber: "0712345678" } as any;
            await expect(paymentLinkService.pay(link.slug, pay)).rejects.toMatchObject({ response_code: 400 });
            await paymentLinkService.pay(link.slug, { ...pay, payerPhone: "+233241234567" });
            expect(fincra.createCheckout).toHaveBeenLastCalledWith(expect.objectContaining({ currency, amount: 7000 }));
        });
    }

    for (const [currency, country, typed, expected] of [["XOF", "CI", "07 12 34 56 78", "+2250712345678"], ["XOF", null, "77 123 45 67", "+221771234567"], ["XOF", "SN", "771234567", "+221771234567"], ["KES", null, "0712345678", "+254712345678"], ["XAF", "CM", "+237 6 71 23 45 67", "+237671234567"]] as const) {
        it(`${currency}: takes the payer's mobile money details here, like the Ghana link, and hands them to Fincra`, async () => {
            const link = await linkFor(currency, country);
            expect((await paymentLinkService.getPublic(link.slug) as any).checkout).toBe(true);
            fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/x", reference: "fcr-1" });
            const payment: any = await paymentLinkService.pay(link.slug, { method: "checkout", momoNetwork: "mtn", momoName: "Ama Payer", momoNumber: typed, email: "ama@tests.solutionpay.co" } as any);
            expect(payment.checkoutUrl).toBe("https://checkout.fincra.com/pay/x");
            expect(fincra.createCheckout).toHaveBeenLastCalledWith(expect.objectContaining({
                currency, amount: 5000,
                customer: { name: "Ama Payer", email: "ama@tests.solutionpay.co", phoneNumber: expected },
            }));
        });
    }

    it("gives Fincra the mobile money number (with its country's code), not a contact phone typed another way", async () => {
        const link = await linkFor("XOF", "SN");
        fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/z", reference: "fcr-3" });
        await paymentLinkService.pay(link.slug, { method: "checkout", momoNetwork: "orange", momoName: "Awa Payer", momoNumber: "77 123 45 67", payerPhone: "+229 01 97 00 00 00", email: "awa@tests.solutionpay.co" } as any);
        expect(fincra.createCheckout).toHaveBeenLastCalledWith(expect.objectContaining({ customer: expect.objectContaining({ phoneNumber: "+221771234567" }) }));
    });

    it("email is optional (the link owner's is used), like the Ghana link", async () => {
        const link = await linkFor("KES", null);
        fincra.createCheckout.mockResolvedValue({ link: "https://checkout.fincra.com/pay/y", reference: "fcr-2" });
        await paymentLinkService.pay(link.slug, { method: "checkout", momoNetwork: "mpesa", momoName: "Ama Payer", momoNumber: "0712345678" } as any);
        expect(fincra.createCheckout).toHaveBeenLastCalledWith(expect.objectContaining({ customer: expect.objectContaining({ name: "Ama Payer", phoneNumber: "+254712345678", email: expect.stringContaining("@") }) }));
    });

    it("asks for the wallet name and number before going to Fincra's page, in words the payer sees", async () => {
        const link = await linkFor("KES", null);
        await expect(paymentLinkService.pay(link.slug, { method: "checkout", momoNumber: "0712345678" } as any))
            .rejects.toMatchObject({ response_code: 400, message: "Enter the name on your wallet" });
        await expect(paymentLinkService.pay(link.slug, { method: "checkout", momoName: "Ama Payer" } as any))
            .rejects.toMatchObject({ response_code: 400, message: "Enter your mobile money number" });
        expect(fincra.createCheckout).not.toHaveBeenCalled();
    });

    it("turns a provider's reason into words a customer can read, without the provider's name", () => {
        expect(customerReason("status 400 — Customer's full name is required")).toBe("Customer's full name is required.");
        expect(customerReason("Fincra: Insufficient funds in the payer's wallet (reference sp-1, bank moniepoint)")).toBe("Insufficient funds in the payer's wallet.");
        expect(customerReason("YellowCard rejected: INVALID_ACCOUNT")).toBeNull();
        expect(customerReason('{"error":"x"}')).toBeNull();
        expect(customerReason("ECONNRESET socket hang up")).toBeNull();
    });

    it("formats phone numbers for each currency's country", () => {
        expect(intlPhone("0241234567", "GHS")).toBe("+233241234567");
        expect(intlPhone("+225 07 12 34 56 78", "XOF", "CI")).toBe("+2250712345678");
        expect(intlPhone("254712345678", "KES")).toBe("+254712345678");
        expect(intlPhone("01 97 12 34 56", "XOF", "BJ")).toBe("+2290197123456");
        expect(intlPhone("77 123 45 67", "XOF", "SN")).toBe("+221771234567");
        expect(intlPhone("12", "KES")).toBeNull();
    });

    it("prices the rates calculator from the provider each currency is routed to", async () => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        const kes = async () => (await new ExchangeRateService().listForUsers()).filter((r) => r.from === "KES" || r.to === "KES");
        // Not routed to Fincra (YellowCard has no KES price in this test): no rate
        expect(await kes()).toEqual([]);
        await platformSettingsService.updateSettings({ operations: { routes: { "send:KES": { main: "fincra" }, "receive:KES": { main: "fincra" } } } } as any, admin.id);
        // Fincra's price (₦2 per shilling here), both ways
        const rates = await kes();
        expect(rates.find((r) => r.from === "KES")?.rate).toBe(2);
        expect(rates.find((r) => r.to === "KES")?.rate).toBe(0.5);
    });
});
