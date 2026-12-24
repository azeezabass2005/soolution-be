import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RoutesError, cleanStoredRoutes, mergeRoutes, pickRoute } from "../src/common/provider-routes";
import { resetTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/db";
import { createUser } from "./helpers/fixtures";
import platformSettingsService from "../src/services/platform-settings.service";
import providerRoutesService from "../src/services/provider-routes.service";
import { ROLE_MAP } from "../src/common/constant";
import providerHealthService, { PAUSE_MS } from "../src/services/provider-health.service";
import { redactProviders } from "../src/middlewares/provider-redaction.middleware";

describe("provider routes (rules)", () => {
    it("keeps today's routes when nothing is chosen: GHS through Fincra, the rest through YellowCard", () => {
        expect(pickRoute({}, "send", "GHS", null).main).toBe("fincra");
        expect(pickRoute({}, "receive", "GHS", null).main).toBe("fincra");
        expect(pickRoute({}, "send", "KES", null).main).toBe("yellowcard");
        expect(pickRoute({}, "send", "XOF", "BF").main).toBe("yellowcard");
        expect(pickRoute({}, "send", "RMB", null).main).toBeNull();
    });

    it("uses a country's own choice before its currency's", () => {
        const routes = mergeRoutes({}, { "send:XOF": { main: "yellowcard" }, "send:GHS": { main: "yellowcard", backup: "fincra" } });
        expect(pickRoute(routes, "send", "GHS", null)).toMatchObject({ main: "yellowcard", backup: "fincra", chosen: true });
        expect(pickRoute(routes, "send", "XOF", "CI").main).toBe("yellowcard");
    });

    it("refuses providers that can't move the currency, a backup equal to the main, and bad keys", () => {
        expect(() => mergeRoutes({}, { "send:RMB": { main: "yellowcard" } })).toThrow(RoutesError);
        expect(() => mergeRoutes({}, { "send:GHS": { main: "fincra", backup: "fincra" } })).toThrow("different provider");
        expect(() => mergeRoutes({}, { "sideways:GHS": { main: "fincra" } })).toThrow("isn't a route");
        expect(() => mergeRoutes({}, { "send:GHS": { main: "paystack" } })).toThrow("Pick a provider");
    });

    it("removes a choice with null (back to the default), and drops stored choices that no longer apply", () => {
        const routes = mergeRoutes({}, { "send:GHS": { main: "yellowcard" } });
        expect(mergeRoutes(routes, { "send:GHS": null })).toEqual({});
        expect(cleanStoredRoutes({ "send:GHS": { main: "yellowcard" }, "send:RMB": { main: "yellowcard" }, junk: 1 })).toEqual({ "send:GHS": { main: "yellowcard" } });
    });

    it("lets a backup with keys go first when the main has none, but never blocks", () => {
        const routes = mergeRoutes({}, { "send:GHS": { main: "yellowcard", backup: "fincra" } });
        expect(pickRoute(routes, "send", "GHS", null, (p) => p === "fincra")).toMatchObject({ main: "fincra", backup: "yellowcard" });
        expect(pickRoute(routes, "send", "GHS", null, () => false)).toMatchObject({ main: "yellowcard", backup: "fincra" });
    });
});

describe("provider routes (saved)", () => {
    let adminId: string;
    beforeAll(startTestDatabase);
    afterAll(stopTestDatabase);
    beforeEach(async () => {
        await resetTestDatabase();
        adminId = (await createUser({ role: ROLE_MAP.ADMIN as any })).id;
    });

    it("guards each provider's flow: after GHS sends move to YellowCard, Fincra's GHS send refuses", async () => {
        await expect(providerRoutesService.assertUses("fincra", "send", "GHS")).resolves.toBeUndefined();
        await platformSettingsService.updateSettings({ operations: { routes: { "send:GHS": { main: "yellowcard" } } } }, adminId);
        await expect(providerRoutesService.assertUses("fincra", "send", "GHS")).rejects.toMatchObject({ details: { code: "ROUTE_CHANGED" } });
        await expect(providerRoutesService.assertUses("yellowcard", "send", "GHS")).resolves.toBeUndefined();
        // Receiving GHS is untouched
        await expect(providerRoutesService.assertUses("fincra", "receive", "GHS")).resolves.toBeUndefined();
        const table = await providerRoutesService.table();
        expect(table["send:GHS"]).toBe("y");
        expect(table["receive:GHS"]).toBe("f");
        expect(table["send:XOF-BF"]).toBe("y");
        // Codes, not partner names: nothing for the privacy filter to change, so customers and staff get the routes intact
        expect(redactProviders(table)).toEqual({ body: table, hits: [] });
        const catalog = await providerRoutesService.catalog();
        expect(redactProviders(catalog).hits).toEqual([]);
        expect(catalog.rows.find((r) => r.key === "send:GHS")?.chosen).toEqual({ main: "y" });
    });

    it("knows whether any route still uses a provider (so background checks of an unused one are skipped)", async () => {
        const { default: config } = await import("../src/config/env.config");
        const before = config.OGATEWAY_API_KEY;
        Object.assign(config, { OGATEWAY_API_KEY: "test_key" });
        try {
            expect(await providerRoutesService.inUse("ogateway")).toBe(false);
            await platformSettingsService.updateSettings({ operations: { routes: { "send:KES": { main: "fincra", backup: "ogateway" } } } } as any, adminId);
            expect(await providerRoutesService.inUse("ogateway")).toBe(true);
            await platformSettingsService.updateSettings({ operations: { routes: { "send:KES": { main: "fincra" } } } } as any, adminId);
            expect(await providerRoutesService.inUse("ogateway")).toBe(false);
        } finally {
            Object.assign(config, { OGATEWAY_API_KEY: before });
        }
    });

    it("sends new payments to the backup while the main is short of funds, and only when a backup is set", async () => {
        await platformSettingsService.updateSettings({ operations: { routes: { "send:KES": { main: "y", backup: "f" } } } }, adminId);
        expect((await providerRoutesService.table())["send:KES"]).toBe("y");
        providerHealthService.pause("yellowcard", "send", "KES", "Balance too low");
        expect((await providerRoutesService.table())["send:KES"]).toBe("f");
        // Internal failover can use either configured provider. New submissions use the effective one.
        await expect(providerRoutesService.assertUses("yellowcard", "send", "KES")).resolves.toBeUndefined();
        await expect(providerRoutesService.assertPrimary("yellowcard", "send", "KES")).rejects.toMatchObject({ details: { code: "ROUTE_CHANGED", provider: "f" } });
        await expect(providerRoutesService.assertPrimary("fincra", "send", "KES")).resolves.toBeUndefined();
        // No backup for UGX: a short main stays the route
        providerHealthService.pause("yellowcard", "send", "UGX", "Balance too low");
        expect((await providerRoutesService.table())["send:UGX"]).toBe("y");
        providerHealthService.clear("yellowcard", "send", "KES");
        expect((await providerRoutesService.table())["send:KES"]).toBe("y");
        // A pause ends by itself
        providerHealthService.pause("yellowcard", "send", "KES", "x", Date.now() - PAUSE_MS - 1);
        expect(providerHealthService.pausedUntil("yellowcard", "send", "KES")).toBeNull();
        providerHealthService.clear("yellowcard", "send", "UGX");
    });

    it("prices a pair for one provider before the general price", async () => {
        const fee = (percent: number) => ({ providerFee: { percent, fixed: 0, min: 0, cap: 0 }, platformFee: { percent: 0, fixed: 0, min: 0, cap: 0 }, rate: { percent: 1, fixed: 0 }, feeCurrency: "GHS", limits: { min: 0, max: 0 } });
        await platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS": fee(1), "NGN-GHS@y": fee(2) } } }, adminId);
        expect((await platformSettingsService.pairPricing("send", "NGN-GHS", null, "yellowcard"))?.providerFee.percent).toBe(2);
        expect((await platformSettingsService.pairPricing("send", "NGN-GHS", null, "fincra"))?.providerFee.percent).toBe(1);
        expect((await platformSettingsService.pairPricing("send", "NGN-GHS"))?.providerFee.percent).toBe(1);
        // Removing the provider's own price brings the currency's back
        await platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS@y": null } } }, adminId);
        expect((await platformSettingsService.pairPricing("send", "NGN-GHS", null, "yellowcard"))?.providerFee.percent).toBe(1);
        await expect(platformSettingsService.updateSettings({ pricing: { send: { "NGN-GHS": null } } }, adminId)).rejects.toThrow("only a provider's own pricing");
    });
});
