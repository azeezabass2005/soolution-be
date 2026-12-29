import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/notification.utils", () => ({
    default: class { sendNotification = vi.fn(); emailService = { sendNotificationEmail: vi.fn() }; },
}));

import paymentLinkService from "../src/services/payment-link.service";
import platformSettingsService from "../src/services/platform-settings.service";
import identityService from "../src/services/identity.service";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { createUser } from "./helpers/fixtures";
import { ROLE_MAP } from "../src/common/constant";

/** The same create / edit / reusable rules whichever provider takes the link's payments */
describe("payment links through YellowCard and OGateway: editable and reusable", () => {
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        vi.restoreAllMocks();
        vi.spyOn(identityService, "assertTransferDetails").mockResolvedValue(undefined as any);
    });

    const routeTo = async (key: string, provider: string) => {
        const admin = await createUser({ role: ROLE_MAP.ADMIN as any });
        await platformSettingsService.updateSettings({ operations: { routes: { [key]: { main: provider } } } } as any, admin.id);
    };

    for (const [currency, country, provider] of [["TZS", null, "yellowcard"], ["XOF", "SN", "yellowcard"], ["GHS", null, "ogateway"]] as const) {
        it(`${currency}${country ? ` (${country})` : ""} through ${provider}`, async () => {
            await routeTo(`receive:${currency}${country ? `-${country}` : ""}`, provider);
            const owner = await createUser();
            const link: any = await paymentLinkService.create(owner.id, { currency, amount: 1000, usage: "single", collect: ["email"], ...(country ? { country } : {}) } as any);
            expect(link).toMatchObject({ usage: "reusable", collect: [] });
            const edited = await paymentLinkService.update(owner.id, link.id, { amount: 1500, title: "Edited", collect: ["name"], redirectUrl: "https://shop.tests.solutionpay.co/ok" });
            expect(edited).toMatchObject({ slug: link.slug, amount: 1500, title: "Edited", collect: ["name"], redirectUrl: "https://shop.tests.solutionpay.co/ok", currency, country: country ?? null });
            expect((await paymentLinkService.list(owner.id))[0]).toMatchObject({ amount: 1500, title: "Edited" });
        });
    }
});
