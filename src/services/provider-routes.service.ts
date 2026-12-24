import config from "../config/env.config";
import platformSettingsService from "./platform-settings.service";
import errorResponseMessage, { ErrorSeverity } from "../common/messages/error-response-message";
import { CURRENCY_COUNTRY, MULTI_COUNTRY_CURRENCIES, ycCountryFor } from "../common/payment-link.constants";
import type { YellowCardMarket } from "./yellowcard.service";
import logger from "../utils/logger.utils";
import providerHealthService from "./provider-health.service";
import {
    CAPABILITIES, PROVIDERS, PROVIDER_CODE, PROVIDER_LABELS, defaultProvider, methodSwitchFor, networkIsOff, payMethodOf, pickRoute, routableCurrencies, routeKey, supports,
    type Direction, type MethodSwitch, type PayMethod, type Provider, type RoutesConfig,
} from "../common/provider-routes";

/**
 * Applies the admin's provider choices: which provider a payment goes
 * through, and a guard each provider's flow calls so a payment can't go
 * through a provider that isn't (or is no longer) its route.
 */
class ProviderRoutesService {
    /** A provider can be used when the server has its keys */
    usable(provider: Provider): boolean {
        switch (provider) {
            case "yellowcard": return !!config.YELLOWCARD_API_KEY;
            case "fincra": return !!config.FINCRA_SECRET_KEY;
            case "ogateway": return !!config.OGATEWAY_API_KEY;
            case "spotflow": return !!config.SPOTFLOW_SECRET_KEY;
        }
    }

    /**
     * The route for a new payment. A provider that just ran short of funds for
     * this currency gives way to the backup (when one is set); with no backup
     * it carries on as before.
     */
    async resolve(direction: Direction, currency: string, country?: string | null) {
        const { routes } = await platformSettingsService.getOperations();
        return this.resolveFrom(routes, direction, currency, country);
    }

    private resolveFrom(routes: RoutesConfig, direction: Direction, currency: string, country?: string | null) {
        return pickRoute(routes ?? {}, direction, currency, ycCountryFor(currency, country), (p) => this.usable(p) && !providerHealthService.pausedUntil(p, direction, currency));
    }

    /**
     * Whether any route uses this provider, as main or backup (set by an admin
     * or by default). Background checks of a provider nobody routes to are skipped.
     */
    async inUse(provider: Provider): Promise<boolean> {
        if (!this.usable(provider)) return false;
        const { routes } = await platformSettingsService.getOperations();
        if (Object.values(routes ?? {}).some((r: any) => r?.main === provider || r?.backup === provider)) return true;
        return Object.values(await this.table()).includes(PROVIDER_CODE[provider]);
    }

    /** The provider a new payment should use */
    async providerFor(direction: Direction, currency: string, country?: string | null): Promise<Provider | null> {
        return (await this.resolve(direction, currency, country)).main;
    }

    /** Throws when `provider` isn't this payment's main or backup provider */
    async assertUses(provider: Provider, direction: Direction, currency: string, country?: string | null, allowBackup = true): Promise<void> {
        const cur = String(currency || "").toUpperCase();
        if (!cur || cur === "NGN") return;
        const route = await this.resolve(direction, cur, country);
        if (route.main === provider || (allowBackup && route.backup === provider)) return;
        throw errorResponseMessage.createError(
            409,
            `${direction === "send" ? "Sending" : "Receiving"} ${cur} has moved to a different payment partner. Refresh the page and try again.`,
            ErrorSeverity.LOW,
            { code: "ROUTE_CHANGED", currency: cur, direction, provider: route.main ? PROVIDER_CODE[route.main] : null },
        );
    }

    /** Initial submissions need the effective route. Only the server can try a backup after a refusal. */
    async assertPrimary(provider: Provider, direction: Direction, currency: string, country?: string | null) {
        return this.assertUses(provider, direction, currency, country, false);
    }

    /** What the admin switched off for this provider's route (country first, then the currency's) */
    async methodSwitch(provider: Provider, direction: Direction, currency: string, country?: string | null): Promise<MethodSwitch> {
        const { methodSwitches } = await platformSettingsService.getOperations();
        const cur = String(currency || "").toUpperCase();
        return methodSwitchFor(methodSwitches, direction, cur, ycCountryFor(cur, country), provider);
    }

    /** Whether bank or mobile money is on for this provider's route */
    async methodOn(provider: Provider, direction: Direction, currency: string, country: string | null | undefined, method: PayMethod): Promise<boolean> {
        return (await this.methodSwitch(provider, direction, currency, country))[method] !== false;
    }

    /**
     * Throws when the admin switched off this way of paying (bank or mobile
     * money) or this mobile money network for the provider's route.
     */
    async assertMethodOn(provider: Provider, direction: Direction, currency: string, country: string | null | undefined, accountType: unknown, network?: unknown): Promise<void> {
        const method = payMethodOf(accountType);
        if (!method) return;
        const cur = String(currency || "").toUpperCase();
        const sw = await this.methodSwitch(provider, direction, cur, country);
        if (sw[method] === false) {
            throw errorResponseMessage.createError(
                400,
                `${method === "bank" ? "Bank" : "Mobile money"} isn't available for ${cur} right now. Choose another way to ${direction === "send" ? "send" : "pay"}.`,
                ErrorSeverity.LOW,
                { code: "METHOD_OFF", method },
            );
        }
        if (method === "momo" && networkIsOff(sw, network)) {
            throw errorResponseMessage.createError(
                400,
                "This mobile money provider isn't available right now. Choose another provider.",
                ErrorSeverity.LOW,
                { code: "NETWORK_OFF" },
            );
        }
    }

    /**
     * What's switched off on each currency's current provider, each way (CFA
     * countries separately), for the app to grey out options. Keys as in
     * table(); routes with everything on are left out.
     */
    async methodsTable(): Promise<Record<string, MethodSwitch>> {
        const { methodSwitches } = await platformSettingsService.getOperations();
        const out: Record<string, MethodSwitch> = {};
        if (!methodSwitches || !Object.keys(methodSwitches).length) return out;
        for (const direction of ["send", "receive"] as const) {
            for (const currency of routableCurrencies(direction)) {
                for (const country of [null, ...(MULTI_COUNTRY_CURRENCIES[currency] ?? [])]) {
                    const provider = await this.providerFor(direction, currency, country);
                    if (!provider) continue;
                    const sw = methodSwitchFor(methodSwitches, direction, currency, country ?? ycCountryFor(currency, null), provider);
                    if (Object.keys(sw).length) out[routeKey(direction, currency, country)] = sw;
                }
            }
        }
        return out;
    }

    /** YellowCard markets require a live channel. Other providers use their configured corridors. */
    async availableMarkets(yellowCard: Record<Direction, YellowCardMarket[]>) {
        const { routes } = await platformSettingsService.getOperations();
        const forDirection = (direction: Direction) => {
            const openYellowCard = new Map(yellowCard[direction].map((market) => [routeKey(direction, market.currency, market.country), market]));
            const available: YellowCardMarket[] = [];
            const viaYellowCard: YellowCardMarket[] = [];
            for (const currency of routableCurrencies(direction)) {
                for (const country of MULTI_COUNTRY_CURRENCIES[currency] ?? [CURRENCY_COUNTRY[currency]]) {
                    const { main } = this.resolveFrom(routes, direction, currency, country);
                    if (main === "yellowcard") {
                        const market = openYellowCard.get(routeKey(direction, currency, country));
                        if (market) {
                            available.push(market);
                            viaYellowCard.push(market);
                        }
                    } else if (main && this.usable(main)) {
                        available.push({ currency, country });
                    }
                }
            }
            return { available, viaYellowCard };
        };
        const send = forDirection("send");
        const receive = forDirection("receive");
        return {
            available: { send: send.available, receive: receive.available },
            viaYellowCard: { send: send.viaYellowCard, receive: receive.viaYellowCard },
        };
    }

    /**
     * Every currency's provider, each way (CFA countries separately), for the
     * app to pick the right flow, as provider codes (customers never see names)
     */
    async table(): Promise<Record<string, string | null>> {
        const out: Record<string, string | null> = {};
        const code = (p: Provider | null) => (p ? PROVIDER_CODE[p] : null);
        for (const direction of ["send", "receive"] as const) {
            for (const currency of routableCurrencies(direction)) {
                out[routeKey(direction, currency)] = code(await this.providerFor(direction, currency));
                for (const country of MULTI_COUNTRY_CURRENCIES[currency] ?? []) {
                    out[routeKey(direction, currency, country)] = code(await this.providerFor(direction, currency, country));
                }
            }
        }
        return out;
    }

    /**
     * Asks a provider, live, whether it can handle this currency this way right
     * now (account switched on, corridor open). Never moves money.
     */
    async check(provider: Provider, direction: Direction, currency: string, country?: string | null): Promise<{ ok: boolean; note: string }> {
        const cur = currency.toUpperCase();
        if (!supports(provider, direction, cur)) return { ok: false, note: `${PROVIDER_LABELS[provider]} isn't connected for ${cur} yet` };
        if (!this.usable(provider)) return { ok: false, note: `${PROVIDER_LABELS[provider]}'s keys aren't set on the server` };
        const market = (country || CURRENCY_COUNTRY[cur] || "").toUpperCase();
        try {
            if (provider === "yellowcard") {
                const { default: yc } = await import("./yellowcard.service");
                const cfg = await yc.getCountryConfig(market, cur);
                const on = direction === "send" ? cfg.send : cfg.receive;
                const types = (direction === "send" ? cfg.channels?.send : cfg.channels?.receive) ?? [];
                return on ? { ok: true, note: `Open (${types.join(", ") || "any channel"})` } : { ok: false, note: `YellowCard has ${direction === "send" ? "sending" : "receiving"} off for ${market}` };
            }
            if (provider === "fincra") {
                const { default: fincra } = await import("./fincra.service");
                const quote = direction === "send"
                    ? await fincra.quote({ sourceCurrency: "NGN", destinationCurrency: cur, amount: ["UGX", "TZS", "XAF", "XOF", "RWF"].includes(cur) ? 10_000 : 100, action: "receive", transactionType: "disbursement", paymentDestination: cur === "ZAR" ? "bank_account" : "mobile_money_wallet" })
                    : await fincra.quote({ sourceCurrency: cur, destinationCurrency: "NGN", amount: ["UGX", "TZS", "XAF", "XOF"].includes(cur) ? 10_000 : 100, action: "send", transactionType: "conversion", paymentDestination: "fliqpay_wallet" });
                if (!(Number(quote?.sourceAmount) > 0)) return { ok: false, note: "Fincra didn't return a price" };
                return direction === "receive" && cur !== "GHS"
                    ? { ok: true, note: `Fincra priced it; payers pay on Fincra's page${["XOF", "XAF"].includes(cur) ? " (they pick their country there)" : ""}, then it's converted to naira` }
                    : { ok: true, note: "Fincra priced it" };
            }
            if (provider === "ogateway") {
                const { default: og } = await import("./ogateway.service");
                const rate = await og.ngnPerUnit(cur, direction);
                return rate > 0 ? { ok: true, note: `OGateway priced it (₦${Math.round(rate * 100) / 100} per ${cur}); payouts come from our ${cur} wallet there` } : { ok: false, note: "OGateway didn't return a rate" };
            }
            if (provider === "spotflow") {
                // It doesn't exchange: open when its keys work and the admin has set the rate
                const { default: platformSettings } = await import("./platform-settings.service");
                const set = (await platformSettings.getOperations()).spotflowRates?.[cur]?.[direction];
                const { default: spotflow } = await import("./spotflow.service");
                await spotflow.mainBalances();
                return set && set.rate > 0
                    ? { ok: true, note: direction === "send"
                        ? `Spotflow answered; ${cur} is priced at your rate (₦${set.rate} per ${cur}). Paid to M-Pesa or Airtel from our ${cur} balance there`
                        : `Spotflow answered; ${cur} is priced at your rate (₦${set.rate} per ${cur}). Payers pay by mobile money on Spotflow's page` }
                    : { ok: false, note: `Spotflow answered, but its ${cur} ${direction} rate isn't set: set it under the route` };
            }
        } catch (error: any) {
            logger.warn("Provider check failed", { provider, direction, currency: cur, error: error?.message });
            return { ok: false, note: String(error?.message || "The provider didn't answer").slice(0, 160) };
        }
        return { ok: false, note: "Unknown provider" };
    }

    /**
     * For the admin screen: every currency, which providers can do it, and
     * what's chosen. Providers as codes (y, f, o): staff who aren't super
     * admins never see partner names in responses; the screen labels them.
     */
    async catalog() {
        const { routes } = await platformSettingsService.getOperations();
        const code = (p: Provider | null | undefined) => (p ? PROVIDER_CODE[p] : null);
        const rows: Array<{
            key: string; direction: Direction; currency: string; country: string | null;
            options: Array<{ provider: string; usable: boolean }>;
            defaultProvider: string | null;
            chosen: { main: string; backup?: string } | null;
            effective: string | null;
            paused: Array<{ provider: string; until: string }>;
        }> = [];
        for (const direction of ["send", "receive"] as const) {
            for (const currency of routableCurrencies(direction)) {
                for (const country of [null, ...(MULTI_COUNTRY_CURRENCIES[currency] ?? [])]) {
                    const key = routeKey(direction, currency, country);
                    rows.push({
                        key, direction, currency, country,
                        options: PROVIDERS.filter((p) => supports(p, direction, currency)).map((p) => ({ provider: PROVIDER_CODE[p], usable: this.usable(p) })),
                        defaultProvider: code(defaultProvider(direction, currency)),
                        chosen: routes?.[key] ? { main: PROVIDER_CODE[routes[key].main], ...(routes[key].backup ? { backup: PROVIDER_CODE[routes[key].backup!] } : {}) } : null,
                        effective: code(await this.providerFor(direction, currency, country)),
                        // Providers sitting out after running short of funds (new payments use the backup)
                        paused: PROVIDERS.filter((p) => supports(p, direction, currency))
                            .map((p) => ({ p, pause: providerHealthService.pausedUntil(p, direction, currency) }))
                            .filter((x) => !!x.pause)
                            .map((x) => ({ provider: PROVIDER_CODE[x.p], until: x.pause!.until.toISOString() })),
                    });
                }
            }
        }
        return { rows, providers: PROVIDERS.map((p) => ({ provider: PROVIDER_CODE[p], usable: this.usable(p), send: CAPABILITIES[p].send, receive: CAPABILITIES[p].receive })) };
    }
}

export default new ProviderRoutesService();
